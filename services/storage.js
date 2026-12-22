'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sha256 } = require('./hash');

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MIN_SIGNATURE_BYTES = 120;
const MAX_SIGNATURE_BYTES = 1024 * 1024; // 1 MB cap

/**
 * Validates a data-URI PNG signature, checks PNG magic bytes, min/max decoded byte size,
 * and returns { buffer, sha256 }.
 */
function validateSignaturePng(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) {
    const err = new Error('Signature must be submitted as a PNG image.');
    err.code = 'invalid_signature';
    throw err;
  }

  const base64Part = dataUrl.slice('data:image/png;base64,'.length);
  if (!base64Part || base64Part.length > MAX_SIGNATURE_BYTES * 1.5) {
    const err = new Error('Signature image exceeds allowed size.');
    err.code = 'invalid_signature';
    throw err;
  }

  const buffer = Buffer.from(base64Part, 'base64');
  if (buffer.length < MIN_SIGNATURE_BYTES) {
    const err = new Error('Signature image is too small or blank. Please draw your signature.');
    err.code = 'invalid_signature';
    throw err;
  }
  if (buffer.length > MAX_SIGNATURE_BYTES) {
    const err = new Error('Signature image exceeds maximum size (1 MB).');
    err.code = 'invalid_signature';
    throw err;
  }
  if (!buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    const err = new Error('Uploaded file is not a valid PNG image.');
    err.code = 'invalid_signature';
    throw err;
  }

  return { buffer, sha256: sha256(buffer) };
}

function isPdfBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
}

class LocalStorage {
  constructor(baseDir) {
    this.baseDir = path.resolve(baseDir);
    fs.mkdirSync(this.baseDir, { recursive: true });
  }

  resolveSafe(key) {
    if (typeof key !== 'string' || !key || key.includes('\0') || key.startsWith('/')) {
      throw new Error('Invalid storage key.');
    }
    const normalized = path.normalize(key).replace(/^(\.\.(\/|\\|$))+/, '');
    const full = path.resolve(this.baseDir, normalized);
    if (!full.startsWith(this.baseDir + path.sep)) {
      throw new Error('Storage key escapes storage directory.');
    }
    return full;
  }

  putBuffer(key, buffer) {
    const full = this.resolveSafe(key);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buffer, { mode: 0o600 });
    return key;
  }

  getBuffer(key) {
    const full = this.resolveSafe(key);
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full);
  }

  exists(key) {
    const full = this.resolveSafe(key);
    return fs.existsSync(full);
  }

  deleteKey(key) {
    const full = this.resolveSafe(key);
    if (fs.existsSync(full)) {
      fs.unlinkSync(full);
    }
  }
}

module.exports = {
  LocalStorage,
  validateSignaturePng,
  isPdfBuffer,
  MIN_SIGNATURE_BYTES,
  MAX_SIGNATURE_BYTES,
};
