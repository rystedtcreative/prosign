#!/usr/bin/env node
'use strict';

/**
 * Helper CLI for firm operators to generate strong random secrets,
 * a bcrypt password hash, and a Base32 TOTP secret + terminal QR code.
 *
 * Usage:
 *   node scripts/setup-secrets.js [--password "your-strong-passphrase"] [--org "Your Firm"]
 *
 * Prints env lines to stdout (never writes into git-tracked files).
 */

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const { generateSecret, buildOtpAuthUri } = require('../services/totp');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--password' && argv[i + 1]) {
      args.password = argv[++i];
    } else if (argv[i] === '--org' && argv[i + 1]) {
      args.org = argv[++i];
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const org = args.org || 'ProSign';
  const rawPassword = args.password || crypto.randomBytes(18).toString('base64url');
  const passwordHash = await bcrypt.hash(rawPassword, 12);
  const totpSecret = generateSecret(20);
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const hashSecret = crypto.randomBytes(32).toString('hex');
  const apiRead = `ps_read_${crypto.randomBytes(24).toString('hex')}`;
  const apiWrite = `ps_write_${crypto.randomBytes(24).toString('hex')}`;
  const otpauth = buildOtpAuthUri({ secret: totpSecret, issuer: org, account: 'operator' });

  console.log('# Copy these generated values into your UNTRACKED `.env` file (chmod 600 .env).');
  console.log('# Never commit `.env` or paste these values into git.');
  console.log(`# Generated operator password (save in your password manager): ${args.password ? '(provided via --password)' : rawPassword}`);
  console.log(`# Authenticator URI (scan the QR code below BEFORE your first login): ${otpauth}`);
  console.log('');
  console.log(`ADMIN_PASSWORD='${passwordHash}'`);
  console.log(`ADMIN_TOTP_SECRET=${totpSecret}`);
  console.log(`SESSION_SECRET=${sessionSecret}`);
  console.log(`HASH_SECRET=${hashSecret}`);
  console.log(`SIGN_API_KEY_READ=${apiRead}`);
  console.log(`SIGN_API_KEY_WRITE=${apiWrite}`);

  if (process.stdout.isTTY) {
    const qrText = await QRCode.toString(otpauth, { type: 'terminal', small: true });
    console.log('\n# Scan with your authenticator app before signing in:');
    console.log(qrText);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
