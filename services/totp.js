'use strict';

const crypto = require('node:crypto');
const QRCode = require('qrcode');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const cleaned = String(str || '').replace(/[\s=-]/g, '').toUpperCase();
  if (!cleaned || !/^[A-Z2-7]+$/.test(cleaned)) {
    throw new Error('Invalid Base32 TOTP secret.');
  }
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateSecret(byteLength = 20) {
  return base32Encode(crypto.randomBytes(byteLength));
}

function hotp(secretBuffer, counter, digits = 6) {
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac('sha1', secretBuffer).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(codeInt % 10 ** digits).padStart(digits, '0');
}

function generateCode(secretBase32, { timeMs = Date.now(), period = 30, digits = 6 } = {}) {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(timeMs / 1000 / period);
  return hotp(key, counter, digits);
}

/**
 * Verifies a 6-digit TOTP code across [-window, +window] steps with timing-safe comparison.
 * Returns { valid: true, counter } on match or { valid: false, counter: null }.
 */
function verifyCode(code, secretBase32, { timeMs = Date.now(), period = 30, digits = 6, window = 1 } = {}) {
  const normalized = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized) || !secretBase32) {
    return { valid: false, counter: null };
  }
  let key;
  try {
    key = base32Decode(secretBase32);
  } catch {
    return { valid: false, counter: null };
  }

  const currentCounter = Math.floor(timeMs / 1000 / period);
  const candidateBuf = Buffer.from(normalized, 'utf8');
  let matchedCounter = null;

  for (let delta = -window; delta <= window; delta++) {
    const step = currentCounter + delta;
    if (step < 0) continue;
    const expected = hotp(key, step, digits);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (expectedBuf.length === candidateBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
      matchedCounter = step;
    }
  }

  return matchedCounter !== null
    ? { valid: true, counter: matchedCounter }
    : { valid: false, counter: null };
}

function buildOtpAuthUri({ secret, issuer = 'ProSign', account = 'operator' }) {
  const cleanSecret = String(secret).replace(/[\s=-]/g, '').toUpperCase();
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({
    secret: cleanSecret,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

async function generateQrDataUrl(otpauthUri) {
  return QRCode.toDataURL(otpauthUri, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 220,
    color: { dark: '#000000', light: '#ffffff' },
  });
}

module.exports = {
  base32Encode,
  base32Decode,
  generateSecret,
  generateCode,
  verifyCode,
  buildOtpAuthUri,
  generateQrDataUrl,
};
