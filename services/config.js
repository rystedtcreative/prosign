'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PLACEHOLDER_RE = /^(changeme|change-?me|replace[_-]?with.*|your[_-]?.*|placeholder.*|secret|password|admin|default|test|123456|0{16,}|f{16,}|a{16,})$/i;
const BCRYPT_PREFIX_RE = /^['"]?\$2[aby]\$/;
const VALID_BCRYPT_RE = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const ALLOWED_PROXY_TOKENS = new Set(['loopback', 'uniquelocal']);

function isPlaceholder(value) {
  if (typeof value !== 'string') return true;
  const v = value.trim();
  if (!v) return true;
  if (PLACEHOLDER_RE.test(v)) return true;
  if (/replace_with/i.test(v)) return true;
  return false;
}

function isValidBase32(value) {
  if (typeof value !== 'string') return false;
  const cleaned = value.replace(/[\s=-]/g, '').toUpperCase();
  return cleaned.length >= 16 && /^[A-Z2-7]+$/.test(cleaned);
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function validateAccentColor(value) {
  if (!value || !String(value).trim()) return '#1e3a5f';
  const v = String(value).trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(v)) {
    throw new Error(`Invalid ACCENT_COLOR "${v}". Expected 6-digit hex color like #1e3a5f.`);
  }
  return v;
}

function hostnameFromAppUrl(appUrl) {
  try {
    return new URL(appUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return '';
  }
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0:0:0:0:0:0:0:1';
}

function isExampleHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  return (
    host === 'example' ||
    host === 'example.com' ||
    host.endsWith('.example') ||
    host.endsWith('.example.com')
  );
}

function extractEmailAddresses(value) {
  const text = String(value || '');
  const matches = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi);
  return matches ? matches.map((item) => item.toLowerCase()) : [];
}

function mailIdentityUsesExampleDomain(value) {
  const emails = extractEmailAddresses(value);
  if (emails.length === 0) {
    const raw = String(value || '').trim().toLowerCase();
    return raw.includes('example.com') || raw.includes('.example');
  }
  return emails.some((email) => isExampleHostname(email.split('@')[1] || ''));
}

function parseTrustProxy(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === '' || s === 'false' || s === '0') {
    return false;
  }
  const tokens = s.split(',').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0 || !tokens.every((t) => ALLOWED_PROXY_TOKENS.has(t))) {
    throw new Error(
      'TRUST_PROXY must be empty (off), "loopback", "uniquelocal", or "loopback,uniquelocal". Do not trust arbitrary proxy hops.'
    );
  }
  const deduped = [...new Set(tokens)];
  return deduped.length === 1 ? deduped[0] : deduped.join(',');
}

function loadConfig(env = process.env, { rootDir = process.cwd() } = {}) {
  const nodeEnv = (env.NODE_ENV || 'development').trim().toLowerCase();
  const isProd = nodeEnv === 'production';
  const isTest = nodeEnv === 'test';
  const errors = [];

  const port = Number.parseInt(env.PORT || '3000', 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    errors.push('PORT must be a valid TCP port number (0-65535).');
  }

  const host = (env.HOST || '127.0.0.1').trim();
  let trustProxy = false;
  try {
    trustProxy = parseTrustProxy(env.TRUST_PROXY);
  } catch (err) {
    errors.push(err.message);
  }

  const appUrlRaw = (env.APP_URL || '').trim().replace(/\/+$/, '');
  if (!appUrlRaw) {
    errors.push('APP_URL is required (e.g., https://sign.yourfirm.com or http://localhost:3000).');
  } else {
    try {
      const parsed = new URL(appUrlRaw);
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        errors.push('APP_URL must use http:// or https://.');
      } else if (isProd) {
        const host = hostnameFromAppUrl(appUrlRaw);
        if (isLoopbackHostname(host)) {
          errors.push('APP_URL must not point to localhost or loopback when NODE_ENV=production.');
        } else if (isExampleHostname(host)) {
          errors.push('APP_URL must not use an example domain (example.com or .example) when NODE_ENV=production.');
        }
      }
    } catch {
      errors.push('APP_URL must be a valid URL.');
    }
  }
  const isHttps = appUrlRaw.startsWith('https://');

  const orgName = (env.ORG_NAME || '').trim();
  if (!orgName) {
    errors.push('ORG_NAME is required.');
  } else if (isProd && orgName.toLowerCase() === 'example studio') {
    errors.push('ORG_NAME must be your firm name when NODE_ENV=production; "Example Studio" is a development placeholder.');
  }

  let accentColor = '#1e3a5f';
  try {
    accentColor = validateAccentColor(env.ACCENT_COLOR);
  } catch (err) {
    errors.push(err.message);
  }

  const adminPassword = (env.ADMIN_PASSWORD || '').trim();
  if (isPlaceholder(adminPassword) || (isProd && adminPassword.length < 12)) {
    errors.push('ADMIN_PASSWORD is missing, uses a placeholder value, or is too short (min 12 chars or bcrypt hash).');
  } else if (BCRYPT_PREFIX_RE.test(adminPassword) && !VALID_BCRYPT_RE.test(adminPassword)) {
    errors.push(
      'ADMIN_PASSWORD looks like a malformed, truncated, or quote-wrapped bcrypt hash. Ensure the full 60-char $2b$... hash is intact without literal surrounding quotes (in Docker Compose .env use single quotes; in systemd/docker run --env-file omit quotes).'
    );
  }

  const adminTotpSecret = (env.ADMIN_TOTP_SECRET || '').trim();
  if (isProd) {
    if (isPlaceholder(adminTotpSecret) || !isValidBase32(adminTotpSecret)) {
      errors.push('ADMIN_TOTP_SECRET is required in production and must be a valid Base32 secret (>= 16 chars).');
    }
  } else if (adminTotpSecret && (isPlaceholder(adminTotpSecret) || !isValidBase32(adminTotpSecret))) {
    errors.push('ADMIN_TOTP_SECRET, when set, must be a valid Base32 secret (>= 16 chars) and not a placeholder.');
  }

  const sessionSecret = (env.SESSION_SECRET || '').trim();
  if (isPlaceholder(sessionSecret) || sessionSecret.length < 32) {
    errors.push('SESSION_SECRET is required, must not be a placeholder, and must be at least 32 characters.');
  }

  const hashSecret = (env.HASH_SECRET || '').trim();
  if (isPlaceholder(hashSecret) || hashSecret.length < 32) {
    errors.push('HASH_SECRET is required, must not be a placeholder, and must be at least 32 characters.');
  }

  if (sessionSecret && hashSecret && sessionSecret === hashSecret) {
    errors.push('SESSION_SECRET and HASH_SECRET must be distinct values.');
  }

  const mailMode = (env.MAIL_MODE || (isProd ? 'smtp' : 'capture')).trim().toLowerCase();
  if (!['smtp', 'capture'].includes(mailMode)) {
    errors.push(`MAIL_MODE must be "smtp" or "capture" (received "${mailMode}").`);
  } else if (isProd && mailMode === 'capture') {
    errors.push('MAIL_MODE=capture is not allowed when NODE_ENV=production. Set MAIL_MODE=smtp.');
  }

  const mailFrom = (env.MAIL_FROM || '').trim();
  const mailNotify = (env.MAIL_NOTIFY || '').trim();
  const mailReplyToRaw = (env.MAIL_REPLY_TO || '').trim();
  const mailReplyTo = mailReplyToRaw || mailNotify;

  if (!mailFrom || isPlaceholder(mailFrom)) {
    errors.push('MAIL_FROM is required.');
  } else if (isProd && mailIdentityUsesExampleDomain(mailFrom)) {
    errors.push('MAIL_FROM must not use example.com or .example when NODE_ENV=production.');
  }
  if (!mailNotify || isPlaceholder(mailNotify)) {
    errors.push('MAIL_NOTIFY is required.');
  } else if (isProd && mailIdentityUsesExampleDomain(mailNotify)) {
    errors.push('MAIL_NOTIFY must not use example.com or .example when NODE_ENV=production.');
  }
  if (mailReplyToRaw && isProd && mailIdentityUsesExampleDomain(mailReplyToRaw)) {
    errors.push('MAIL_REPLY_TO must not use example.com or .example when NODE_ENV=production.');
  }

  const smtpHost = (env.SMTP_HOST || '').trim();
  const smtpPort = Number.parseInt(env.SMTP_PORT || '587', 10);
  const smtpSecure = parseBoolean(env.SMTP_SECURE, smtpPort === 465);
  const smtpUser = (env.SMTP_USER || '').trim();
  const smtpPass = (env.SMTP_PASS || '').trim();

  if (mailMode === 'smtp') {
    if (!smtpHost || isPlaceholder(smtpHost)) {
      errors.push('SMTP_HOST is required when MAIL_MODE=smtp.');
    }
    if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
      errors.push('SMTP_PORT must be a valid port number when MAIL_MODE=smtp.');
    }
  }

  const apiKeyRead = (env.SIGN_API_KEY_READ || '').trim();
  const apiKeyWrite = (env.SIGN_API_KEY_WRITE || '').trim();
  if (apiKeyRead && (isPlaceholder(apiKeyRead) || apiKeyRead.length < 24)) {
    errors.push('SIGN_API_KEY_READ must be at least 24 characters and not a placeholder.');
  }
  if (apiKeyWrite && (isPlaceholder(apiKeyWrite) || apiKeyWrite.length < 24)) {
    errors.push('SIGN_API_KEY_WRITE must be at least 24 characters and not a placeholder.');
  }

  const dataDir = path.resolve(rootDir, env.DATA_DIR || './data');
  const dbPath = path.resolve(rootDir, env.DB_PATH || path.join(dataDir, 'app.sqlite'));
  const filesDir = path.resolve(rootDir, env.FILES_DIR || path.join(dataDir, 'files'));
  const mailCaptureDir = path.resolve(rootDir, env.MAIL_CAPTURE_DIR || path.join(dataDir, 'mail'));

  const consentFile = path.resolve(rootDir, env.CONSENT_FILE || path.join(rootDir, 'config', 'consent.md'));
  const plansFile = path.resolve(rootDir, env.PLANS_FILE || path.join(rootDir, 'config', 'plans.json'));
  const brandLogoPath = (env.BRAND_LOGO_PATH || '').trim()
    ? path.resolve(rootDir, env.BRAND_LOGO_PATH.trim())
    : '';

  if (brandLogoPath && !fs.existsSync(brandLogoPath)) {
    errors.push(`BRAND_LOGO_PATH does not exist: ${brandLogoPath}`);
  }

  const appTimezone = (env.APP_TIMEZONE || 'UTC').trim() || 'UTC';
  const chromePath = (env.CHROME_PATH || '').trim();

  if (errors.length > 0) {
    const err = new Error(`ProSign configuration error — refusing to boot:\n- ${errors.join('\n- ')}`);
    err.code = 'CONFIG_INVALID';
    err.details = errors;
    throw err;
  }

  const sha256Hex = (val) => crypto.createHash('sha256').update(val).digest('hex');

  return Object.freeze({
    nodeEnv,
    isProd,
    isTest,
    port,
    host,
    trustProxy,
    appUrl: appUrlRaw,
    isHttps,
    orgName,
    accentColor,
    brandLogoPath,
    appTimezone,
    dataDir,
    dbPath,
    filesDir,
    mailCaptureDir,
    consentFile,
    plansFile,
    chromePath,
    adminPassword,
    adminTotpSecret,
    sessionSecret,
    hashSecret,
    mailMode,
    mailFrom,
    mailNotify,
    mailReplyTo,
    smtp: Object.freeze({
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      user: smtpUser,
      pass: smtpPass,
    }),
    apiKeys: Object.freeze({
      readHash: apiKeyRead ? sha256Hex(apiKeyRead) : null,
      writeHash: apiKeyWrite ? sha256Hex(apiKeyWrite) : null,
      configured: Boolean(apiKeyRead || apiKeyWrite),
    }),
  });
}

module.exports = {
  loadConfig,
  isPlaceholder,
  isValidBase32,
  validateAccentColor,
  parseTrustProxy,
  isLoopbackHostname,
  isExampleHostname,
  mailIdentityUsesExampleDomain,
};
