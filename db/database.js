'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  client_name TEXT,
  amount_cents INTEGER,
  content_markup TEXT NOT NULL,
  content_html TEXT NOT NULL,
  frozen_at TEXT,
  frozen_html_sha256 TEXT,
  frozen_consent_version_id TEXT,
  frozen_consent_sha256 TEXT,
  frozen_consent_html TEXT,
  frozen_consent_electronic_label TEXT,
  frozen_consent_intent_label TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'sent', 'viewed', 'signed', 'expired', 'lost')),
  evidence_hmac TEXT,
  signed_pdf_token_hash TEXT UNIQUE,
  signed_pdf_cache_key TEXT,
  lost_at TEXT,
  lost_by TEXT,
  lost_reason TEXT,
  lost_note TEXT,
  lost_prev_status TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS signers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id INTEGER NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  invite_token_hash TEXT UNIQUE,
  token_expires TEXT NOT NULL,
  signed_at TEXT,
  signed_name TEXT,
  signature_storage_key TEXT,
  signature_sha256 TEXT,
  selected_options_json TEXT,
  payment_plan_id TEXT,
  payment_plan_json TEXT,
  consent_electronic INTEGER NOT NULL DEFAULT 0,
  consent_intent INTEGER NOT NULL DEFAULT 0,
  consent_version_id TEXT,
  consent_sha256 TEXT,
  evidence_hmac TEXT,
  expired_logged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS reviewers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id INTEGER NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  review_token_hash TEXT UNIQUE NOT NULL,
  token_expires TEXT NOT NULL,
  viewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id INTEGER NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  signer_id INTEGER REFERENCES signers(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT NOT NULL,
  limit_key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  PRIMARY KEY (bucket, limit_key)
);

CREATE TABLE IF NOT EXISTS api_confirm_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT UNIQUE NOT NULL,
  proposal_id INTEGER NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  signer_id INTEGER NOT NULL REFERENCES signers(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'api',
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  sid_hash TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS totp_used_steps (
  step INTEGER PRIMARY KEY,
  used_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status);
CREATE INDEX IF NOT EXISTS idx_proposals_created ON proposals(created_at);
CREATE INDEX IF NOT EXISTS idx_signers_proposal ON signers(proposal_id);
CREATE INDEX IF NOT EXISTS idx_signers_token_hash ON signers(invite_token_hash);
CREATE INDEX IF NOT EXISTS idx_reviewers_proposal ON reviewers(proposal_id);
CREATE INDEX IF NOT EXISTS idx_reviewers_token_hash ON reviewers(review_token_hash);
CREATE INDEX IF NOT EXISTS idx_audit_proposal ON audit_events(proposal_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_events(proposal_id, event_type);
CREATE INDEX IF NOT EXISTS idx_confirm_expires ON api_confirm_tokens(expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
`;

const PROPOSAL_MIGRATION_COLS = [
  ['frozen_consent_version_id', 'TEXT'],
  ['frozen_consent_sha256', 'TEXT'],
  ['frozen_consent_html', 'TEXT'],
  ['frozen_consent_electronic_label', 'TEXT'],
  ['frozen_consent_intent_label', 'TEXT'],
];

function ensureColumns(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(proposals)').all().map((c) => c.name));
  for (const [name, type] of PROPOSAL_MIGRATION_COLS) {
    if (!cols.has(name)) {
      db.exec(`ALTER TABLE proposals ADD COLUMN ${name} ${type}`);
    }
  }
}

function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);
  ensureColumns(db);

  if (dbPath !== ':memory:') {
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {
      // Best-effort on non-POSIX filesystems
    }
  }

  return db;
}

function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if transaction already aborted
    }
    throw err;
  }
}

module.exports = {
  openDatabase,
  withTransaction,
  SCHEMA_SQL,
};
