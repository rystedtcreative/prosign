'use strict';

/**
 * Warnings for markup that parses but loses or garbles content.
 * Advisory only: nothing here changes what is parsed, stored or rendered.
 */

// Attributes each block reads. Must cover exactly the parser's KNOWN_BLOCKS.
const BLOCK_ATTRS = Object.freeze({
  hero: ['title', 'client', 'date'],
  section: ['heading'],
  text: [],
  cta: [],
  deliverables: ['heading'],
  timeline: ['heading'],
  options: ['heading'],
  pricing: ['heading'],
  agreement: ['heading'],
  signature: ['label'],
  paymentplan: [],
});

const ATTR_RE = /([a-z][a-z0-9_-]*)=(?:"([^"]*)"|(\S+))/gi;

function excerpt(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > 60 ? `${flat.slice(0, 60)}...` : flat;
}

function lintAttrs(tag, attrString, warnings) {
  let badQuotes = false;
  const leftover = attrString.replace(ATTR_RE, (_match, name, _quoted, bare) => {
    if (bare !== undefined && /^['"\u2018\u2019\u201c\u201d]/.test(bare)) badQuotes = true;
    if (!BLOCK_ATTRS[tag].includes(name.toLowerCase())) {
      warnings.push(`[${tag}] ignored unknown attribute "${name}"`);
    }
    return '';
  });
  if (badQuotes || leftover.trim()) {
    warnings.push(`[${tag}] attributes were misread: "${excerpt(attrString)}". Wrap values in double quotes, without " or ] inside them`);
  }
}

function lintLines(tag, lines, isUsed, expected, warnings) {
  const ignored = lines.filter((line) => !isUsed(line));
  if (ignored.length > 0) {
    warnings.push(`[${tag}] ignored ${ignored.length} line(s) not written as "${expected}": "${excerpt(ignored[0])}"`);
  }
  if (ignored.length === lines.length) {
    warnings.push(`[${tag}] is empty`);
  }
}

function lintBlock(tag, attrString, inner, warnings) {
  lintAttrs(tag, attrString, warnings);

  const content = inner.trim();
  const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);

  switch (tag) {
    case 'hero':
    case 'signature':
    case 'paymentplan':
      if (content) warnings.push(`[${tag}] takes no inner content; dropped: "${excerpt(content)}"`);
      break;

    case 'text':
    case 'cta':
    case 'agreement':
      if (!content) warnings.push(`[${tag}] is empty`);
      break;

    case 'deliverables':
      lintLines(tag, lines, (l) => l.startsWith('- '), '- Item', warnings);
      break;

    case 'timeline':
      lintLines(tag, lines, (l) => l.startsWith('- '), '- Phase | Duration', warnings);
      break;

    case 'pricing':
      lintLines(tag, lines, (l) => /^-{3,}$/.test(l) || l.includes('|'), 'Label | $Amount', warnings);
      break;

    case 'options': {
      if (!content) {
        warnings.push('[options] is empty');
        break;
      }
      if (!content.startsWith('::')) {
        warnings.push(`[options] each option must start with "::"; the text before the first one was read as an option: "${excerpt(lines[0])}"`);
      }
      const indented = content.match(/^[ \t]+::.*$/m);
      if (indented) {
        warnings.push(`[options] indented "::" line was read as body text, not a new option: "${excerpt(indented[0])}"`);
      }
      break;
    }
  }
}

function lintOutsideText(text, warnings) {
  if (text.trim()) {
    warnings.push(`Dropped text outside any block: "${excerpt(text)}"`);
  }
}

module.exports = { BLOCK_ATTRS, lintBlock, lintOutsideText };
