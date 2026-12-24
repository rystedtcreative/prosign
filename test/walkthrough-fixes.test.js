'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  startTestServer,
  CookieClient,
  SAMPLE_MARKUP,
  makeValidPngDataUrl,
  makeFakePdfBuffer,
  TEST_API_READ,
  createTempDir,
  buildTestEnv,
} = require('./helpers');
const { createApp } = require('../app');

function extractTokenFromMail(mail, prefix) {
  const re = new RegExp(`/${prefix}/([0-9a-f]{64})`);
  const m = String(mail.text || '').match(re);
  return m ? m[1] : null;
}

async function signProposal(baseUrl, token, { name, options }) {
  const resp = await fetch(`${baseUrl}/sign/${token}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      signer_name: name,
      signature_png: makeValidPngDataUrl(),
      selected_options: options,
      consent_electronic: true,
      consent_intent: true,
    }),
  });
  return resp;
}

test('builder preview HTML includes a server-computed selected total without iframe scripts', async () => {
  const srv = await startTestServer();
  try {
    const admin = new CookieClient(srv.baseUrl);
    await admin.loginAdmin({ totpSecret: srv.env.ADMIN_TOTP_SECRET });
    const { csrf, text } = await admin.extractCsrf('/admin/proposals/new');
    assert.ok(text.includes('sandbox="allow-same-origin"'));
    assert.equal(text.includes('allow-scripts'), false);

    const previewResp = await admin.request('/admin/builder/preview', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrf,
        Accept: 'application/json',
      },
      body: JSON.stringify({ mode: 'markup', title: 'Preview Total', markup: SAMPLE_MARKUP }),
    });
    assert.equal(previewResp.status, 200);
    const preview = await previewResp.json();
    assert.ok(preview.preview_html.includes('data-options-total'));
    assert.equal(preview.preview_html.includes('data-options-total>—</span>'), false);
    assert.ok(preview.preview_html.includes('$3,000'));
    assert.ok(preview.preview_html.includes('Monthly Hosting ($200/mo)'));
    assert.ok(preview.preview_html.includes('Pay in Full'));
  } finally {
    await srv.close();
  }
});

test('seed proposal #2 hero title and client match the rewritten list title', () => {
  const tmpDir = createTempDir();
  const env = buildTestEnv(tmpDir, { NODE_ENV: 'development' });
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/seed.js')], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const ctx = createApp({ env, rootDir: path.resolve(__dirname, '..') });
  try {
    const sent = ctx.db.prepare('SELECT * FROM proposals WHERE id = 2').get();
    assert.ok(sent);
    assert.equal(sent.title, 'Quarterly Advisory Retainer — Example Co');
    assert.equal(sent.client_name, 'Example Co');
    assert.ok(sent.content_markup.includes('title="Quarterly Advisory Retainer"'));
    assert.ok(sent.content_markup.includes('client="Example Co"'));
    assert.equal(sent.content_markup.includes('Brand & Website Strategy'), false);
    assert.ok(sent.content_html.includes('Quarterly Advisory Retainer'));
    assert.equal(sent.content_html.includes('Brand &amp; Website Strategy'), false);
  } finally {
    ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reviewer link after signing shows executed selections and signed state', async () => {
  const srv = await startTestServer();
  try {
    const { proposals, inviter, reviewer } = srv.ctx.services;
    const draft = proposals.createDraft({ title: 'Review After Sign', markup: SAMPLE_MARKUP });
    await inviter.addSignerAndInvite(draft.id, { name: 'Ada Example', email: 'ada@example.com' });
    const signToken = extractTokenFromMail(srv.readCapturedMail()[0], 'sign');
    const signed = await signProposal(srv.baseUrl, signToken, {
      name: 'Ada Example',
      options: ['Core Site', 'Copywriting Add-On'],
    });
    assert.equal(signed.status, 200);

    await reviewer.createAndSendReviewLink(draft.id, { name: 'Riley Reviewer', email: 'riley@example.com' });
    const reviewToken = extractTokenFromMail(srv.readCapturedMail().at(-1), 'review');
    const revResp = await fetch(`${srv.baseUrl}/review/${reviewToken}`);
    assert.equal(revResp.status, 200);
    const html = await revResp.text();
    assert.ok(html.includes('Read-Only Review Copy'));
    assert.equal(html.includes('Not signed yet'), false);
    assert.ok(html.includes('Selected Options'));
    assert.ok(html.includes('Core Site'));
    assert.ok(html.includes('Copywriting Add-On'));
    assert.ok(html.includes('Signed by:'));
    assert.equal(html.includes('id="sig-canvas"'), false);

    const revPost = await fetch(`${srv.baseUrl}/review/${reviewToken}/submit`, { method: 'POST' });
    assert.equal(revPost.status, 405);
  } finally {
    await srv.close();
  }
});

test('admin list, detail, and API show the selected total after a signature that exceeds the headline', async () => {
  const srv = await startTestServer();
  try {
    const { proposals, inviter } = srv.ctx.services;
    const draft = proposals.createDraft({ title: 'Selected Total Proposal', markup: SAMPLE_MARKUP });
    assert.equal(draft.amount_cents, 300000);

    await inviter.addSignerAndInvite(draft.id, { name: 'Ada Example', email: 'ada@example.com' });
    const signToken = extractTokenFromMail(srv.readCapturedMail()[0], 'sign');
    const signed = await signProposal(srv.baseUrl, signToken, {
      name: 'Ada Example',
      options: ['Core Site', 'Copywriting Add-On'],
    });
    assert.equal(signed.status, 200);

    const summary = proposals.getSummaryById(draft.id);
    assert.equal(summary.amount_cents, 300000);
    assert.equal(summary.selected_amount_cents, 400000);

    const admin = new CookieClient(srv.baseUrl);
    await admin.loginAdmin({ totpSecret: srv.env.ADMIN_TOTP_SECRET });
    const listHtml = await (await admin.request('/admin?status=signed')).text();
    assert.ok(listHtml.includes('$4,000'));
    const detailHtml = await (await admin.request(`/admin/proposals/${draft.id}`)).text();
    assert.ok(detailHtml.includes('$4,000'));
    assert.ok(/Selected Total/i.test(detailHtml));

    const api = await fetch(`${srv.baseUrl}/api/v1/proposals/${draft.id}`, {
      headers: { Authorization: `Bearer ${TEST_API_READ}` },
    });
    assert.equal(api.status, 200);
    const body = await api.json();
    assert.equal(body.proposal.amount_cents, 300000);
    assert.equal(body.proposal.selected_amount_cents, 400000);
  } finally {
    await srv.close();
  }
});

test('rotated executed-PDF token returns a small HTML 404 page', async () => {
  const srv = await startTestServer({
    pdfRenderer: async () => makeFakePdfBuffer('rotate-404'),
  });
  try {
    const { proposals, inviter } = srv.ctx.services;
    const draft = proposals.createDraft({ title: 'PDF 404 Proposal', markup: SAMPLE_MARKUP });
    await inviter.addSignerAndInvite(draft.id, { name: 'Ada Example', email: 'ada@example.com' });
    const signToken = extractTokenFromMail(srv.readCapturedMail()[0], 'sign');
    const signed = await signProposal(srv.baseUrl, signToken, {
      name: 'Ada Example',
      options: ['Core Site'],
    });
    assert.equal(signed.status, 200);

    const originalPdfToken = extractTokenFromMail(srv.readCapturedMail()[1], 'signed-pdf');
    assert.ok(originalPdfToken);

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

    const oldAfterRotate = await fetch(`${srv.baseUrl}/signed-pdf/${originalPdfToken}`);
    assert.equal(oldAfterRotate.status, 404);
    const html = await oldAfterRotate.text();
    assert.ok(html.length > 0);
    assert.ok(/html/i.test(html));
    assert.ok(/not found|no longer|invalid|replaced/i.test(html));
  } finally {
    await srv.close();
  }
});

test('new proposal builder defaults include options, payment plan, and hero title from internal title', async () => {
  const srv = await startTestServer();
  try {
    const admin = new CookieClient(srv.baseUrl);
    await admin.loginAdmin({ totpSecret: srv.env.ADMIN_TOTP_SECRET });
    const page = await (await admin.request('/admin/proposals/new')).text();
    assert.ok(page.includes('/js/admin-builder.js'));

    const js = fs.readFileSync(path.resolve(__dirname, '../public/js/admin-builder.js'), 'utf8');
    const defaultsMatch = js.match(/function defaultBlocks\(\) \{[\s\S]*?\n  \}/);
    assert.ok(defaultsMatch, 'defaultBlocks() should exist');
    const defaults = defaultsMatch[0];
    assert.ok(defaults.includes("type: 'options'"));
    assert.ok(defaults.includes("type: 'paymentplan'"));
    assert.equal(defaults.includes("title: 'Project Proposal'"), false);
    assert.ok(js.includes('heroTitleFromInternal') || js.includes('syncHeroTitleFromInternal'));
  } finally {
    await srv.close();
  }
});

test('capture-mail viewer is available to the operator in capture mode and hidden otherwise', async () => {
  const srv = await startTestServer();
  try {
    const { proposals, inviter } = srv.ctx.services;
    const draft = proposals.createDraft({ title: 'Mail Viewer Proposal', markup: SAMPLE_MARKUP });
    await inviter.addSignerAndInvite(draft.id, { name: 'Ada Example', email: 'ada@example.com' });

    const unauth = await fetch(`${srv.baseUrl}/admin/captured-mail`, { redirect: 'manual' });
    assert.ok(unauth.status === 302 || unauth.status === 401);

    const admin = new CookieClient(srv.baseUrl);
    await admin.loginAdmin({ totpSecret: srv.env.ADMIN_TOTP_SECRET });
    const mailPage = await admin.request('/admin/captured-mail');
    assert.equal(mailPage.status, 200);
    const html = await mailPage.text();
    assert.ok(html.includes('ada@example.com'));
    assert.ok(html.includes('Mail Viewer Proposal'));
    assert.equal(html.includes(srv.env.SESSION_SECRET), false);
    assert.equal(html.includes(srv.env.HASH_SECRET), false);
    assert.equal(html.includes(srv.env.ADMIN_PASSWORD), false);
  } finally {
    await srv.close();
  }

  const smtpSrv = await startTestServer({
    envOverrides: { MAIL_MODE: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: '1025' },
  });
  try {
    const admin = new CookieClient(smtpSrv.baseUrl);
    await admin.loginAdmin({ totpSecret: smtpSrv.env.ADMIN_TOTP_SECRET });
    const hidden = await admin.request('/admin/captured-mail');
    assert.equal(hidden.status, 404);
  } finally {
    await smtpSrv.close();
  }

  const prodSrv = await startTestServer({
    envOverrides: {
      NODE_ENV: 'production',
      MAIL_MODE: 'smtp',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1025',
      APP_URL: 'https://sign.northwind.test',
      ORG_NAME: 'Northwind Advisory',
      MAIL_FROM: 'Northwind Advisory <proposals@northwind.test>',
      MAIL_NOTIFY: 'operator@northwind.test',
    },
  });
  try {
    const admin = new CookieClient(prodSrv.baseUrl);
    await admin.loginAdmin({ totpSecret: prodSrv.env.ADMIN_TOTP_SECRET });
    const hidden = await admin.request('/admin/captured-mail');
    assert.equal(hidden.status, 404);
    const listHtml = await (await admin.request('/admin')).text();
    assert.equal(listHtml.includes('/admin/captured-mail'), false);
    assert.equal(listHtml.includes(prodSrv.env.SESSION_SECRET), false);
    assert.equal(listHtml.includes(prodSrv.env.HASH_SECRET), false);
  } finally {
    await prodSrv.close();
  }
});

test('expired invite returns HTTP 410 with an HTML expiry page', async () => {
  const srv = await startTestServer();
  try {
    const { proposals, inviter } = srv.ctx.services;
    const draft = proposals.createDraft({ title: 'Expired Invite Proposal', markup: SAMPLE_MARKUP });
    await inviter.addSignerAndInvite(draft.id, { name: 'Ada Example', email: 'ada@example.com' });
    const token = extractTokenFromMail(srv.readCapturedMail()[0], 'sign');
    srv.ctx.db
      .prepare('UPDATE signers SET token_expires = ? WHERE proposal_id = ?')
      .run('2020-01-01T00:00:00.000Z', draft.id);

    const resp = await fetch(`${srv.baseUrl}/sign/${token}`);
    assert.equal(resp.status, 410);
    const html = await resp.text();
    assert.ok(html.includes('Signing Link Expired'));
    assert.equal(proposals.getSummaryById(draft.id).status, 'expired');
  } finally {
    await srv.close();
  }
});
