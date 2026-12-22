#!/usr/bin/env node
'use strict';

/**
 * Automated ProSign Release Scrub Gate
 *
 * Scans the repository tree to guarantee:
 * 1. Zero private firm names, private domains, private mailboxes, brand hex colors,
 *    proprietary icon kits, vendor-specific integrations, or copied consent sentences.
 * 2. No committed `.env` files, SQLite databases, or real secret patterns.
 * 3. `AGENTS.md` strictly follows the firm-install-only runbook policy (no contributor,
 *    maintainer, test-suite, or release instructions).
 *
 * Pass `--public-release` before flipping the repository public to also fail if internal
 * planning documents remain in the tree.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_RELEASE = process.argv.includes('--public-release');

// Decode private banlist entries from Base64 so this script contains zero literal private strings.
const decode = (b64) => Buffer.from(b64, 'base64').toString('utf8');

const BANNED_STRINGS = [
  // Private firm names & slugs
  decode('cnlzdGVkdA=='),
  decode('ciBjcmVhdGl2ZQ=='),
  decode('cmNyZWF0aXZl'),
  // Private domains & mailboxes
  decode('am9zaHVhQA=='),
  // Private brand hex colors & names
  decode('IzBjODc0Yw=='),
  decode('I2ZlZTcwMA=='),
  decode('I2M5YjgwMA=='),
  decode('cmFuZ2UgZ3JlZW4='),
  // Proprietary icon kit & private font/asset identifiers
  decode('a2l0LmZvbnRhd2Vzb21lLmNvbQ=='),
  decode('MmEyZGM0N2NlMQ=='),
  decode('cmVicmFuZGxvZ28='),
  decode('cmEtdGhlbWU='),
  // Private vendor / deploy infrastructure
  decode('ZHJlYW1vYmplY3Rz'),
  decode('b2JqZWN0cy11cy1lYXN0LTEuZHJlYW0uaW8='),
  decode('cmVzZW5kX2FwaV9rZXk='),
  decode('YXBpLnJlc2VuZC5jb20='),
  decode('Z21haWxfYXBwX3Bhc3N3b3Jk'),
  decode('c2xhY2tfd2ViaG9va191cmw='),
  decode('c3RyaXBlX2FwaV9rZXk='),
  decode('YWlydGFibGUgcGFzc2NvZGVz'),
  decode('ZGhfeHZjdmhk'),
  // Copied private legal/pricing strings
  decode('ZXNpZ24gY29tcGxpYW50'),
  decode('NTAlIGRlcG9zaXQgZHVlIG5vdw=='),
  decode('aSBpbnRlbmQgdGhpcyBlbGVjdHJvbmljIHNpZ25hdHVyZSB0byBiZSBteSBsZWdhbGx5IGJpbmRpbmcgc2lnbmF0dXJl'),
];

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'data']);
const SELF_FILES = new Set(['scripts/scrub-check.js']);

function walk(dir, relBase = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full, rel));
    } else if (entry.isFile()) {
      out.push({ rel, full });
    }
  }
  return out;
}

function runScrubCheck({ rootDir = ROOT, publicRelease = PUBLIC_RELEASE } = {}) {
  const failures = [];
  const notices = [];
  const files = walk(rootDir);

  for (const { rel, full } of files) {
    // 1. Forbidden untracked/secret files in tree
    if (/^\.env(\..+)?$/i.test(path.basename(rel)) && path.basename(rel) !== '.env.example') {
      failures.push(`Secret env file present in repository tree: ${rel}`);
      continue;
    }
    if (/\.(sqlite|sqlite-wal|sqlite-shm|db|pem|key)$/i.test(rel)) {
      failures.push(`Forbidden runtime/key artifact in repository tree: ${rel}`);
      continue;
    }

    if (SELF_FILES.has(rel)) continue;

    // Internal planning doc check
    if (rel === 'opensource-sign.plan.md') {
      if (publicRelease) {
        failures.push('Internal planning doc opensource-sign.plan.md must be removed before public release.');
      } else {
        notices.push('Pre-release notice: remove opensource-sign.plan.md before making repository public.');
      }
      continue;
    }

    // Skip binary images
    if (/\.(png|jpg|jpeg|gif|ico|webp|pdf|woff2?)$/i.test(rel)) continue;

    const text = fs.readFileSync(full, 'utf8');
    const lower = text.toLowerCase();

    for (const banned of BANNED_STRINGS) {
      if (lower.includes(banned)) {
        failures.push(`Banned private/copied pattern matched in ${rel}`);
      }
    }

    // Disallow hardcoded fallback session secret in JS code
    if (rel.endsWith('.js') && !rel.startsWith('test/') && !rel.endsWith('config.js')) {
      if (/session_secret\s*\|\|\s*['"`]/i.test(text)) {
        failures.push(`Fallback SESSION_SECRET detected in ${rel}`);
      }
    }

    // Check for accidentally committed real private keys or live tokens
    if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text)) {
      failures.push(`Private key material detected in ${rel}`);
    }
  }

  // Dedicated AGENTS.md policy audit (per spec §1, §5 step 12, §7)
  const agentsPath = path.join(rootDir, 'AGENTS.md');
  if (!fs.existsSync(agentsPath)) {
    failures.push('AGENTS.md is missing.');
  } else {
    const agentsText = fs.readFileSync(agentsPath, 'utf8');
    const forbiddenAgentPatterns = [
      { re: /\bnpm\s+(?:run\s+)?test\b/i, msg: 'AGENTS.md must not instruct running the contributor test suite.' },
      { re: /\b(?:pull request|open a pr|cut a release|release tag|npm publish)\b/i, msg: 'AGENTS.md must not contain contributor or release instructions.' },
      { re: /\b(?:contributor guide|maintainer guide|for maintainers|for contributors)\b/i, msg: 'AGENTS.md must not act as a contributor/maintainer guide.' },
      { re: /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/, msg: 'AGENTS.md must not contain a real bcrypt hash.' },
      { re: /\b(?:ps_read_|ps_write_)[0-9a-f]{24,}\b/i, msg: 'AGENTS.md must not contain a real API key.' },
    ];
    for (const { re, msg } of forbiddenAgentPatterns) {
      if (re.test(agentsText)) {
        failures.push(msg);
      }
    }

    const requiredAgentConcepts = [
      { re: /docker\s+compose/i, msg: 'AGENTS.md must cover starting ProSign with Docker Compose.' },
      { re: /\.env\.example/i, msg: 'AGENTS.md must reference .env.example.' },
      { re: /ORG_NAME/, msg: 'AGENTS.md must mention ORG_NAME.' },
      { re: /SMTP/i, msg: 'AGENTS.md must cover SMTP configuration.' },
      { re: /ADMIN_TOTP_SECRET/i, msg: 'AGENTS.md must cover TOTP configuration.' },
      { re: /SIGN_API_BASE/, msg: 'AGENTS.md must mention SIGN_API_BASE for MCP.' },
      { re: /SIGN_API_KEY/, msg: 'AGENTS.md must mention SIGN_API_KEY for MCP.' },
      { re: /config\/consent\.md/i, msg: 'AGENTS.md must instruct leaving config/consent.md placeholder until counsel replaces it outside the repo.' },
      { re: /first invite/i, msg: 'AGENTS.md must state that the first invite stays in /admin and MCP cannot send it.' },
    ];
    for (const { re, msg } of requiredAgentConcepts) {
      if (!re.test(agentsText)) {
        failures.push(msg);
      }
    }
  }

  return { ok: failures.length === 0, failures, notices };
}

if (require.main === module) {
  const res = runScrubCheck();
  for (const n of res.notices) {
    console.warn(`[notice] ${n}`);
  }
  if (!res.ok) {
    console.error('ProSign scrub gate FAILED:');
    for (const f of res.failures) {
      console.error(`  - ${f}`);
    }
    process.exit(1);
  }
  console.log('ProSign scrub gate PASSED.');
}

module.exports = { runScrubCheck };
