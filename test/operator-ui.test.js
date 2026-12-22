'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, CookieClient, SAMPLE_MARKUP } = require('./helpers');

test('operator UI end-to-end: dashboard, invite, audit log, lost, reopen, duplicate, and draft-only delete', async () => {
  const srv = await startTestServer();
  try {
    const admin = new CookieClient(srv.baseUrl);
    await admin.loginAdmin({ totpSecret: srv.env.ADMIN_TOTP_SECRET });

    // 1. Dashboard loads
    const { resp: dashResp, text: dashHtml, csrf } = await admin.extractCsrf('/admin');
    assert.equal(dashResp.status, 200);
    assert.ok(dashHtml.includes('Open Proposals'));

    // 2. Create draft via admin UI
    const createResp = await admin.request('/admin/proposals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf, title: 'Operator UI Test', markup: SAMPLE_MARKUP }),
    });
    assert.equal(createResp.status, 302);
    const detailPath = createResp.headers.get('location');
    const id = Number(detailPath.match(/\/admin\/proposals\/(\d+)/)[1]);

    // 3. Duplicate draft via admin UI -> creates a second draft
    const dupResp = await admin.request(`/admin/proposals/${id}/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf }),
    });
    assert.equal(dupResp.status, 302);
    const dupEditPath = dupResp.headers.get('location');
    const dupId = Number(dupEditPath.match(/\/admin\/proposals\/(\d+)\/edit/)[1]);
    assert.notEqual(dupId, id);

    // 4. Delete the duplicate draft -> succeeds
    const delDraft = await admin.request(`/admin/proposals/${dupId}/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Accept: 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(delDraft.status, 200);

    // 5. Invite signer from admin UI
    const invResp = await admin.request(`/admin/proposals/${id}/signers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf, name: 'Ada Example', email: 'ada@example.com' }),
    });
    assert.equal(invResp.status, 302);

    // 6. Deleting a sent proposal is rejected with 409
    const delSent = await admin.request(`/admin/proposals/${id}/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Accept: 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(delSent.status, 409);

    // 7. Admin remind preview -> confirm flow
    const remPrev = await admin.request(`/admin/proposals/${id}/remind/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf }),
    });
    assert.equal(remPrev.status, 200);
    const remHtml = await remPrev.text();
    assert.ok(remHtml.includes('Ada Example'));
    const confirmToken = remHtml.match(/name="confirm_token"\s+value="([^"]+)"/)[1];
    assert.ok(confirmToken);

    const remConf = await admin.request(`/admin/proposals/${id}/remind/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf, confirm_token: confirmToken }),
    });
    assert.equal(remConf.status, 302);
    assert.equal(srv.readCapturedMail().length, 2);

    // 8. Mark lost & reopen from admin UI
    const lostResp = await admin.request(`/admin/proposals/${id}/lost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf, reason: 'chose_competitor', note: 'Went with another shop' }),
    });
    assert.equal(lostResp.status, 302);
    assert.equal(srv.ctx.services.proposals.getSummaryById(id).status, 'lost');

    const reopenResp = await admin.request(`/admin/proposals/${id}/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf }),
    });
    assert.equal(reopenResp.status, 302);
    assert.equal(srv.ctx.services.proposals.getSummaryById(id).status, 'sent');

    // 9. Detail page renders audit log entries
    const detailPage = await (await admin.request(`/admin/proposals/${id}`)).text();
    assert.ok(detailPage.includes('document_frozen'));
    assert.ok(detailPage.includes('invite_sent'));
    assert.ok(detailPage.includes('marked_lost'));
    assert.ok(detailPage.includes('reopened'));
  } finally {
    await srv.close();
  }
});
