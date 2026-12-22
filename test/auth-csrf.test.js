'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateCode, verifyCode } = require('../services/totp');
const { sanitizeAdminRedirect } = require('../middleware/admin-auth');
const { startTestServer, CookieClient, TEST_PASSWORD } = require('./helpers');

test('TOTP RFC 6238 generation/verification and redirect sanitization', () => {
  // Official RFC 6238 SHA-1 test vector: secret "12345678901234567890" (Base32: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ)
  const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  // At T = 59s -> 287082 (last 6 digits of 94287082)
  assert.equal(generateCode(rfcSecret, { timeMs: 59 * 1000 }), '287082');
  assert.equal(verifyCode('287082', rfcSecret, { timeMs: 59 * 1000 }).valid, true);
  assert.equal(verifyCode('000000', rfcSecret, { timeMs: 59 * 1000 }).valid, false);

  assert.equal(sanitizeAdminRedirect('/admin/proposals/4'), '/admin/proposals/4');
  assert.equal(sanitizeAdminRedirect('https://evil.example/admin'), '/admin');
  assert.equal(sanitizeAdminRedirect('//evil.example/admin'), '/admin');
  assert.equal(sanitizeAdminRedirect('/sign/abc'), '/admin');
});

test('operator auth: bcrypt, TOTP + replay block, cookie flags, CSRF on admin POSTs, and fail-closed rate limit', async () => {
  const srv = await startTestServer({
    envOverrides: { APP_URL: 'https://sign.example.com' },
  });
  try {
    const client = new CookieClient(srv.baseUrl);

    // 1. Unauthenticated access redirects to login (HTML) and returns 401 (JSON)
    const unauthHtml = await client.request('/admin');
    assert.equal(unauthHtml.status, 302);
    assert.ok(unauthHtml.headers.get('location').startsWith('/admin/login'));

    const unauthJson = await client.request('/admin', { headers: { Accept: 'application/json' } });
    assert.equal(unauthJson.status, 401);

    // 2. CSRF required on /admin/login POST
    const noCsrfLogin = await client.request('/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: TEST_PASSWORD }),
    });
    assert.equal(noCsrfLogin.status, 403);

    // 3. Valid password moves to /admin/login/totp with HttpOnly + SameSite=Lax + Secure cookie (APP_URL is https)
    const { csrf } = await client.extractCsrf('/admin/login');
    const pwResp = await client.request('/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf, password: TEST_PASSWORD, redirect: '/admin' }),
    });
    assert.equal(pwResp.status, 302);
    assert.equal(pwResp.headers.get('location'), '/admin/login/totp');
    const setCookie = pwResp.headers.getSetCookie().join('; ');
    assert.ok(/HttpOnly/i.test(setCookie));
    assert.ok(/SameSite=Lax/i.test(setCookie));
    assert.ok(/Secure/i.test(setCookie));

    // 4. Valid TOTP completes login; replaying the exact same code in a second login is blocked
    const { csrf: totpCsrf } = await client.extractCsrf('/admin/login/totp');
    const code = generateCode(srv.env.ADMIN_TOTP_SECRET);
    const totpResp = await client.request('/admin/login/totp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: totpCsrf, code }),
    });
    assert.equal(totpResp.status, 302);
    assert.equal(totpResp.headers.get('location'), '/admin');

    // Session stored in SQLite (not memory!)
    const sessCount = srv.ctx.db.prepare('SELECT COUNT(*) AS n FROM sessions').get();
    assert.ok(sessCount.n >= 1);

    // Replay attempt with same 6-digit TOTP code in a fresh client fails with 401
    const replayClient = new CookieClient(srv.baseUrl);
    const { csrf: c2 } = await replayClient.extractCsrf('/admin/login');
    await replayClient.request('/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: c2, password: TEST_PASSWORD }),
    });
    const { csrf: tc2 } = await replayClient.extractCsrf('/admin/login/totp');
    const replayResp = await replayClient.request('/admin/login/totp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: tc2, code }),
    });
    assert.equal(replayResp.status, 401);

    // 5. CSRF required on authenticated state-changing admin routes
    const noCsrfLogout = await client.request('/admin/logout', { method: 'POST' });
    assert.equal(noCsrfLogout.status, 403);

    const noCsrfCreate = await client.request('/admin/proposals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ title: 'X', markup: '[text]Hi[/text]' }),
    });
    assert.equal(noCsrfCreate.status, 403);

    // 6. Failed password attempts trigger 429 lockout
    const bruteClient = new CookieClient(srv.baseUrl);
    const { csrf: bc } = await bruteClient.extractCsrf('/admin/login');
    for (let i = 0; i < 5; i++) {
      const r = await bruteClient.request('/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ _csrf: bc, password: 'wrong-password-attempt' }),
      });
      assert.equal(r.status, 401);
    }
    const locked = await bruteClient.request('/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: bc, password: TEST_PASSWORD }),
    });
    assert.equal(locked.status, 429);

    // 7. Fail-closed rate limiter returns 503 if SQLite throws
    const origCheck = srv.ctx.services.rateLimiter.check;
    srv.ctx.services.rateLimiter.check = () => {
      throw new Error('simulated sqlite I/O failure');
    };
    const failClosed = await bruteClient.request('/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: bc, password: TEST_PASSWORD }),
    });
    assert.equal(failClosed.status, 503);
    srv.ctx.services.rateLimiter.check = origCheck;
  } finally {
    await srv.close();
  }
});
