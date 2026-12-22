'use strict';

const fs = require('node:fs');
const { sha256 } = require('./hash');

function escHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInlineMarkdown(str) {
  return escHtml(str)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

function renderSimpleMarkdown(body) {
  const blocks = String(body || '').trim().split(/\n{2,}/);
  const html = [];
  for (const raw of blocks) {
    const block = raw.trim();
    if (!block) continue;
    if (block.startsWith('### ')) {
      html.push(`<h4>${renderInlineMarkdown(block.slice(4))}</h4>`);
    } else if (block.startsWith('## ')) {
      html.push(`<h3>${renderInlineMarkdown(block.slice(3))}</h3>`);
    } else if (block.startsWith('> ')) {
      const inner = block
        .split('\n')
        .map((line) => line.replace(/^>\s?/, ''))
        .join(' ');
      html.push(`<blockquote class="consent-notice">${renderInlineMarkdown(inner)}</blockquote>`);
    } else if (/^\d+\.\s+/.test(block)) {
      const items = block
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => `<li>${renderInlineMarkdown(l.replace(/^\d+\.\s+/, ''))}</li>`)
        .join('');
      html.push(`<ol>${items}</ol>`);
    } else {
      html.push(`<p>${renderInlineMarkdown(block.replace(/\n/g, ' '))}</p>`);
    }
  }
  return html.join('\n');
}

function parseFrontmatter(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: text.trim() };
  }
  const meta = {};
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) meta[key] = val;
  }
  return { meta, body: match[2].trim() };
}

function loadConsent(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const hash = sha256(raw);
  const { meta, body } = parseFrontmatter(raw);
  const baseVersion = meta.version_id || 'custom';
  const versionId = `${baseVersion}:${hash.slice(0, 12)}`;

  const electronicLabel =
    meta.consent_electronic_label ||
    'I consent to conduct this signing transaction electronically.';
  const intentLabel =
    meta.consent_intent_label ||
    'I intend my drawn signature and typed name to serve as my electronic signature.';

  return Object.freeze({
    versionId,
    baseVersion,
    sha256: hash,
    electronicLabel,
    intentLabel,
    bodyMarkdown: body,
    bodyHtml: renderSimpleMarkdown(body),
  });
}

module.exports = {
  loadConsent,
  parseFrontmatter,
  renderSimpleMarkdown,
};
