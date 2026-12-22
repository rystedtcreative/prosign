'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const bcrypt = require('bcryptjs');
const { createApp } = require('../app');
const { generateSecret, generateCode } = require('../services/totp');

const TEST_SESSION_SECRET = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809';
const TEST_HASH_SECRET = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0';
const TEST_API_READ = 'ps_read_1234567890abcdef1234567890abcdef1234567890abcdef';
const TEST_API_WRITE = 'ps_write_abcdef1234567890abcdef1234567890abcdef1234567890';
const TEST_PASSWORD = 'super-strong-test-password-9876';
const TEST_PASSWORD_HASH = bcrypt.hashSync(TEST_PASSWORD, 4);

const SAMPLE_MARKUP = `[hero title="Website Redesign Proposal" client="Acme Example LLC" date="2026-07-01"]
[/hero]

[section heading="Scope"]
[/section]

[text]
We propose redesigning your marketing website.

**Key Goals**

Faster pages and clearer messaging.
[/text]

[deliverables heading="Deliverables"]
- Site architecture and wireframes
- Production deployment
[/deliverables]

[timeline heading="Schedule"]
- Discovery | Week 1
- Build | Weeks 2-3
[/timeline]

[options heading="Choose Scope"]
:: Core Site | $3,000 | featured
Everything needed for launch.

:: Copywriting Add-On | $1,000 | optional
Optional interview-based copywriting.

:: Monthly Hosting | $200/mo | monthly
Managed hosting billed monthly.
[/options]

[paymentplan]
[/paymentplan]

[agreement heading="Terms"]
Placeholder agreement terms for testing.
[/agreement]

[cta]
Sign below to accept.
[/cta]

[signature label="Client Signature"]
[/signature]
`;

/**
 * Generates a real valid PNG (> 150 bytes) with genuine PNG magic bytes & IHDR/IDAT/IEND chunks.
 */
function makeValidPngDataUrl() {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }
  const width = 40;
  const height = 20;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rawRows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3, 255);
    row[0] = 0;
    // Draw a black diagonal line so image is non-blank & compresses > 120 bytes
    const x = Math.min(width - 1, y * 2);
    row[1 + x * 3] = 0;
    row[1 + x * 3 + 1] = 0;
    row[1 + x * 3 + 2] = 0;
    rawRows.push(row);
  }
  const idat = zlib.deflateSync(Buffer.concat(rawRows));
  const png = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function makeFakePdfBuffer(label = 'test') {
  return Buffer.from(`%PDF-1.4\n% ${label}\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n`, 'ascii');
}

function createTempDir(prefix = 'prosign-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildTestEnv(tmpDir, overrides = {}) {
  const totpSecret = overrides.ADMIN_TOTP_SECRET !== undefined ? overrides.ADMIN_TOTP_SECRET : generateSecret(20);
  return {
    NODE_ENV: 'test',
    PORT: '0',
    HOST: '127.0.0.1',
    APP_URL: 'http://127.0.0.1:3000',
    ORG_NAME: 'Example Studio',
    ACCENT_COLOR: '#1e3a5f',
    DATA_DIR: tmpDir,
    ADMIN_PASSWORD: TEST_PASSWORD_HASH,
    ADMIN_TOTP_SECRET: totpSecret,
    SESSION_SECRET: TEST_SESSION_SECRET,
    HASH_SECRET: TEST_HASH_SECRET,
    MAIL_MODE: 'capture',
    MAIL_FROM: 'Example Studio <proposals@example.com>',
    MAIL_NOTIFY: 'operator@example.com',
    SIGN_API_KEY_READ: TEST_API_READ,
    SIGN_API_KEY_WRITE: TEST_API_WRITE,
    ...overrides,
  };
}

async function startTestServer({ envOverrides = {}, plans = null, pdfRenderer = null } = {}) {
  const tmpDir = createTempDir();
  if (plans) {
    const plansPath = path.join(tmpDir, 'plans.json');
    fs.writeFileSync(plansPath, JSON.stringify(plans, null, 2));
    envOverrides = { ...envOverrides, PLANS_FILE: plansPath };
  }
  const env = buildTestEnv(tmpDir, envOverrides);
  const ctx = createApp({ env, rootDir: path.resolve(__dirname, '..'), pdfRenderer });

  const server = await new Promise((resolve) => {
    const s = ctx.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    ctx,
    env,
    tmpDir,
    server,
    baseUrl,
    readCapturedMail() {
      const file = ctx.services.mailer.captureFilePath;
      if (!fs.existsSync(file)) return [];
      return fs
        .readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      ctx.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

class CookieClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookies = new Map();
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  captureSetCookies(resp) {
    const list = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
    for (const raw of list) {
      const first = raw.split(';')[0];
      const eq = first.indexOf('=');
      if (eq === -1) continue;
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      if (!val || /Max-Age=0/i.test(raw)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
    }
  }

  async request(urlPath, { method = 'GET', headers = {}, body, redirect = 'manual' } = {}) {
    const h = { ...headers };
    const ck = this.cookieHeader();
    if (ck) h.Cookie = ck;
    const resp = await fetch(`${this.baseUrl}${urlPath}`, { method, headers: h, body, redirect });
    this.captureSetCookies(resp);
    return resp;
  }

  async extractCsrf(htmlPath) {
    const resp = await this.request(htmlPath);
    const text = await resp.text();
    const m =
      text.match(/name="_csrf"\s+value="([^"]+)"/) ||
      text.match(/data-csrf="([^"]+)"/);
    return { resp, text, csrf: m ? m[1] : null };
  }

  async loginAdmin({ password = TEST_PASSWORD, totpSecret = null } = {}) {
    const { csrf } = await this.extractCsrf('/admin/login');
    const loginResp = await this.request('/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf, password, redirect: '/admin' }),
    });
    if (loginResp.status !== 302) return loginResp;

    const loc = loginResp.headers.get('location');
    if (loc === '/admin/login/totp' && totpSecret) {
      const { csrf: totpCsrf } = await this.extractCsrf('/admin/login/totp');
      const code = generateCode(totpSecret);
      return this.request('/admin/login/totp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ _csrf: totpCsrf, code }),
      });
    }
    return loginResp;
  }
}

module.exports = {
  TEST_PASSWORD,
  TEST_PASSWORD_HASH,
  TEST_SESSION_SECRET,
  TEST_HASH_SECRET,
  TEST_API_READ,
  TEST_API_WRITE,
  SAMPLE_MARKUP,
  makeValidPngDataUrl,
  makeFakePdfBuffer,
  createTempDir,
  buildTestEnv,
  startTestServer,
  CookieClient,
};
