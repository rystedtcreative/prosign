'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isSnapChromeBinary, pdfFilename, absolutizeLocalUrls } = require('../services/pdf');
const { redactPath } = require('../services/redact');
const {
  startTestServer,
  CookieClient,
  SAMPLE_MARKUP,
  makeValidPngDataUrl,
  makeFakePdfBuffer,
} = require('./helpers');

test('PDF helpers, Snap Chrome rejection, print stylesheet, and path redaction', () => {
  assert.equal(pdfFilename('Acme Corp — Q3 Proposal!'), 'Acme-Corp-Q3-Proposal.pdf');
  assert.equal(pdfFilename('!!!'), 'proposal.pdf');
  assert.ok(pdfFilename('a'.repeat(120)).length <= 84);

  assert.equal(isSnapChromeBinary('/snap/bin/chromium'), true);
  assert.equal(isSnapChromeBinary('/usr/bin/google-chrome-stable'), false);

  const abs = absolutizeLocalUrls('<link href="/css/proposal.css"><img src="https://example.com/a.png">', 'http://127.0.0.1:3000');
  assert.ok(abs.includes('href="http://127.0.0.1:3000/css/proposal.css"'));
  assert.ok(abs.includes('src="https://example.com/a.png"'));

  // Print stylesheet exists and includes @media print + html[data-pdf="true"]
  const css = fs.readFileSync(path.resolve(__dirname, '../public/css/proposal.css'), 'utf8');
  assert.ok(css.includes('@media print'));
  assert.ok(css.includes('html[data-pdf="true"]'));

  // Path redaction strips tokens while keeping admin/api paths readable
  assert.equal(redactPath('/sign/abcdef012345/submit'), '/sign/[redacted]/submit');
  assert.equal(redactPath('/review/abcdef012345'), '/review/[redacted]');
  assert.equal(redactPath('/signed-pdf/abcdef012345'), '/signed-pdf/[redacted]');
  assert.equal(redactPath('/admin/proposals/42?token=secret123'), '/admin/proposals/42?token=[redacted]');
  assert.equal(redactPath('/api/v1/proposals?open=true'), '/api/v1/proposals?open=true');
});

test('PDF unavailable returns 503 when CHROME_PATH is unset', async () => {
  const srv = await startTestServer({ envOverrides: { CHROME_PATH: '' } });
  try {
    const draft = srv.ctx.services.proposals.createDraft({ title: 'No Chrome Test', markup: SAMPLE_MARKUP });
    await srv.ctx.services.inviter.addSignerAndInvite(draft.id, { name: 'Ada Example', email: 'ada@example.com' });
    const mail = srv.readCapturedMail()[0];
    const token = mail.text.match(/\/sign\/([0-9a-f]{64})/)[1];

    const resp = await fetch(`${srv.baseUrl}/sign/${token}/pdf`);
    assert.equal(resp.status, 503);
    const data = await resp.json();
    assert.equal(data.error.code, 'pdf_unavailable');
  } finally {
    await srv.close();
  }
});

test('executed PDF caching and admin rotation: old link 404, new link 200 with noindex/no-store headers', async () => {
  let renderCalls = 0;
  const srv = await startTestServer({
    pdfRenderer: async () => {
      renderCalls++;
      return makeFakePdfBuffer(`render-${renderCalls}`);
    },
  });

  try {
    const { proposals, inviter } = srv.ctx.services;
    const draft = proposals.createDraft({ title: 'Executed PDF Proposal', markup: SAMPLE_MARKUP });
    await inviter.addSignerAndInvite(draft.id, { name: 'Ada Example', email: 'ada@example.com' });

    const inviteMail = srv.readCapturedMail()[0];
    const signToken = inviteMail.text.match(/\/sign\/([0-9a-f]{64})/)[1];

    // Sign proposal -> mints hashed executed PDF link included in confirmation email
    const signResp = await fetch(`${srv.baseUrl}/sign/${signToken}/submit`, {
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
    assert.equal(signResp.status, 200);

    const signerCopyMail = srv.readCapturedMail()[1];
    const originalPdfToken = signerCopyMail.text.match(/\/signed-pdf\/([0-9a-f]{64})/)[1];
    assert.ok(originalPdfToken);

    // 1st GET -> cache miss (renders & caches PDF)
    const r1 = await fetch(`${srv.baseUrl}/signed-pdf/${originalPdfToken}`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('content-type'), 'application/pdf');
    assert.equal(r1.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(r1.headers.get('cache-control'), 'private, no-store');
    const bytes1 = Buffer.from(await r1.arrayBuffer());
    assert.equal(bytes1.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.equal(renderCalls, 1);

    // 2nd GET -> cache hit (does NOT invoke renderer again)
    const r2 = await fetch(`${srv.baseUrl}/signed-pdf/${originalPdfToken}`);
    assert.equal(r2.status, 200);
    assert.equal(renderCalls, 1);

    // Rotate executed PDF token via admin route (with CSRF)
    const admin = new CookieClient(srv.baseUrl);
    await admin.loginAdmin({ totpSecret: srv.env.ADMIN_TOTP_SECRET });
    const { csrf } = await admin.extractCsrf(`/admin/proposals/${draft.id}`);

    const rotateResp = await admin.request(`/admin/proposals/${draft.id}/signed-pdf-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrf,
        Accept: 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(rotateResp.status, 200);
    const rotated = await rotateResp.json();
    assert.ok(rotated.token && rotated.token !== originalPdfToken);

    // Old link IMMEDIATELY returns 404; new link returns 200!
    const oldAfterRotate = await fetch(`${srv.baseUrl}/signed-pdf/${originalPdfToken}`);
    assert.equal(oldAfterRotate.status, 404);
    const oldHtml = await oldAfterRotate.text();
    assert.ok(oldHtml.includes('PDF Link Not Found'));
    assert.ok(oldHtml.includes('replaced by a newer link'));

    const newAfterRotate = await fetch(`${srv.baseUrl}/signed-pdf/${rotated.token}`);
    assert.equal(newAfterRotate.status, 200);
  } finally {
    await srv.close();
  }
});
