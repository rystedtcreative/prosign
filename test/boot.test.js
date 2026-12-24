'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadConfig } = require('../services/config');
const { createTempDir, buildTestEnv, startTestServer } = require('./helpers');

function buildProdEnv(tmpDir, overrides = {}) {
  return buildTestEnv(tmpDir, {
    NODE_ENV: 'production',
    APP_URL: 'https://sign.northwind.test',
    ORG_NAME: 'Northwind Advisory',
    MAIL_MODE: 'smtp',
    MAIL_FROM: 'Northwind Advisory <proposals@northwind.test>',
    MAIL_NOTIFY: 'operator@northwind.test',
    SMTP_HOST: 'smtp.northwind.test',
    ...overrides,
  });
}

test('boot refuses missing required secrets and placeholder values', () => {
  const tmpDir = createTempDir();
  try {
    assert.throws(
      () => loadConfig({ NODE_ENV: 'production' }),
      /refusing to boot/i
    );

    const withChangeme = buildProdEnv(tmpDir, {
      SESSION_SECRET: 'changeme',
    });
    assert.throws(() => loadConfig(withChangeme), /SESSION_SECRET/);

    const withPlaceholder = buildProdEnv(tmpDir, {
      HASH_SECRET: 'REPLACE_WITH_64_HEX_RANDOM_HMAC_SECRET',
    });
    assert.throws(() => loadConfig(withPlaceholder), /HASH_SECRET/);

    const withSameSecrets = buildProdEnv(tmpDir, {
      SESSION_SECRET: 'c'.repeat(64),
      HASH_SECRET: 'c'.repeat(64),
    });
    assert.throws(() => loadConfig(withSameSecrets), /distinct/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('production boot refuses empty ADMIN_TOTP_SECRET and arbitrary TRUST_PROXY', () => {
  const tmpDir = createTempDir();
  try {
    const noTotp = buildProdEnv(tmpDir, {
      ADMIN_TOTP_SECRET: '',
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

test('production boot accepts a real firm origin, smtp mail, and non-example identities', () => {
  const tmpDir = createTempDir();
  try {
    const cfg = loadConfig(buildProdEnv(tmpDir));
    assert.equal(cfg.isProd, true);
    assert.equal(cfg.mailMode, 'smtp');
    assert.equal(cfg.appUrl, 'https://sign.northwind.test');
    assert.equal(cfg.orgName, 'Northwind Advisory');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('production boot refuses MAIL_MODE=capture', () => {
  const tmpDir = createTempDir();
  try {
    assert.throws(
      () => loadConfig(buildProdEnv(tmpDir, { MAIL_MODE: 'capture' })),
      /MAIL_MODE=capture/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('production boot refuses localhost, loopback, and example APP_URL values', () => {
  const tmpDir = createTempDir();
  try {
    for (const appUrl of [
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://[::1]:3000',
      'https://sign.example.com',
      'https://prosign.example',
    ]) {
      assert.throws(
        () => loadConfig(buildProdEnv(tmpDir, { APP_URL: appUrl })),
        /APP_URL must not/,
        appUrl
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('production boot refuses example mail identities and Example Studio', () => {
  const tmpDir = createTempDir();
  try {
    assert.throws(
      () => loadConfig(buildProdEnv(tmpDir, { MAIL_FROM: 'Northwind Advisory <proposals@example.com>' })),
      /MAIL_FROM must not use example/
    );
    assert.throws(
      () => loadConfig(buildProdEnv(tmpDir, { MAIL_NOTIFY: 'operator@firm.example' })),
      /MAIL_NOTIFY must not use example/
    );
    assert.throws(
      () => loadConfig(buildProdEnv(tmpDir, { MAIL_REPLY_TO: 'reply@example.com' })),
      /MAIL_REPLY_TO must not use example/
    );
    assert.throws(
      () => loadConfig(buildProdEnv(tmpDir, { ORG_NAME: 'Example Studio' })),
      /Example Studio/
    );
    assert.throws(
      () => loadConfig(buildProdEnv(tmpDir, { ORG_NAME: 'example studio' })),
      /Example Studio/
    );
    assert.throws(
      () => loadConfig(buildProdEnv(tmpDir, { ORG_NAME: '' })),
      /ORG_NAME is required/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('development boot still allows capture mail, localhost, and Example Studio seed identities', () => {
  const tmpDir = createTempDir();
  try {
    const cfg = loadConfig(buildTestEnv(tmpDir, { NODE_ENV: 'development' }));
    assert.equal(cfg.isProd, false);
    assert.equal(cfg.mailMode, 'capture');
    assert.equal(cfg.orgName, 'Example Studio');
    assert.equal(cfg.appUrl, 'http://127.0.0.1:3000');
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
