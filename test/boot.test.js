'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadConfig } = require('../services/config');
const { createTempDir, buildTestEnv, startTestServer } = require('./helpers');

test('boot refuses missing required secrets and placeholder values', () => {
  const tmpDir = createTempDir();
  try {
    assert.throws(
      () => loadConfig({ NODE_ENV: 'production' }),
      /refusing to boot/i
    );

    const withChangeme = buildTestEnv(tmpDir, {
      NODE_ENV: 'production',
      SESSION_SECRET: 'changeme',
      MAIL_MODE: 'smtp',
      SMTP_HOST: 'smtp.example.com',
    });
    assert.throws(() => loadConfig(withChangeme), /SESSION_SECRET/);

    const withPlaceholder = buildTestEnv(tmpDir, {
      NODE_ENV: 'production',
      HASH_SECRET: 'REPLACE_WITH_64_HEX_RANDOM_HMAC_SECRET',
      MAIL_MODE: 'smtp',
      SMTP_HOST: 'smtp.example.com',
    });
    assert.throws(() => loadConfig(withPlaceholder), /HASH_SECRET/);

    const withSameSecrets = buildTestEnv(tmpDir, {
      NODE_ENV: 'production',
      SESSION_SECRET: 'c'.repeat(64),
      HASH_SECRET: 'c'.repeat(64),
      MAIL_MODE: 'smtp',
      SMTP_HOST: 'smtp.example.com',
    });
    assert.throws(() => loadConfig(withSameSecrets), /distinct/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('production boot refuses empty ADMIN_TOTP_SECRET and arbitrary TRUST_PROXY', () => {
  const tmpDir = createTempDir();
  try {
    const noTotp = buildTestEnv(tmpDir, {
      NODE_ENV: 'production',
      ADMIN_TOTP_SECRET: '',
      MAIL_MODE: 'smtp',
      SMTP_HOST: 'smtp.example.com',
    });
    assert.throws(() => loadConfig(noTotp), /ADMIN_TOTP_SECRET/);

    const badProxy = buildTestEnv(tmpDir, {
      TRUST_PROXY: '1',
    });
    assert.throws(() => loadConfig(badProxy), /TRUST_PROXY/);

    const validLoopback = buildTestEnv(tmpDir, { TRUST_PROXY: 'loopback' });
    assert.equal(loadConfig(validLoopback).trustProxy, 'loopback');

    const defaultProxy = buildTestEnv(tmpDir, { TRUST_PROXY: '' });
    assert.equal(loadConfig(defaultProxy).trustProxy, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('health endpoint returns 200 and strict security headers are set', async () => {
  const srv = await startTestServer();
  try {
    const res = await fetch(`${srv.baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { ok: true });

    const csp = res.headers.get('content-security-policy');
    assert.ok(csp && csp.includes("default-src 'self'"));
    assert.ok(!csp.includes('unsafe-inline'));
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

    const splash = await fetch(`${srv.baseUrl}/`);
    assert.equal(splash.status, 200);
    const html = await splash.text();
    assert.ok(html.includes('Example Studio'));

    const themeCss = await fetch(`${srv.baseUrl}/brand/theme.css`);
    assert.equal(themeCss.status, 200);
    assert.ok((await themeCss.text()).includes('#1e3a5f'));
  } finally {
    await srv.close();
  }
});
