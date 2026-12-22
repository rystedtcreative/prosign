'use strict';

const { KNOWN_BLOCKS } = require('./parser');

function sanitizeAttr(value) {
  return String(value || '')
    .replace(/\r?\n/g, ' ')
    .replace(/"/g, "'")
    .replace(/\[|\]/g, '')
    .trim();
}

function attrStr(name, value) {
  const clean = sanitizeAttr(value);
  return clean ? ` ${name}="${clean}"` : '';
}

function serializeBlock(block) {
  if (!block || typeof block !== 'object' || !KNOWN_BLOCKS.has(block.type)) {
    throw new Error(`Unsupported proposal block type: ${block ? block.type : 'unknown'}`);
  }

  switch (block.type) {
    case 'hero': {
      const attrs =
        attrStr('title', block.title) +
        attrStr('client', block.client) +
        attrStr('date', block.date);
      return `[hero${attrs}]\n[/hero]`;
    }

    case 'section': {
      const attrs = attrStr('heading', block.heading);
      return `[section${attrs}]\n[/section]`;
    }

    case 'text': {
      const body = Array.isArray(block.paragraphs)
        ? block.paragraphs.map((p) => String(p || '').trim()).filter(Boolean).join('\n\n')
        : String(block.body || '').replace(/\r\n/g, '\n').trim();
      return `[text]\n${body}\n[/text]`;
    }

    case 'cta': {
      const body = Array.isArray(block.paragraphs)
        ? block.paragraphs.map((p) => String(p || '').trim()).filter(Boolean).join('\n\n')
        : String(block.body || '').replace(/\r\n/g, '\n').trim();
      return `[cta]\n${body}\n[/cta]`;
    }

    case 'deliverables': {
      const attrs = attrStr('heading', block.heading);
      const items = (Array.isArray(block.items) ? block.items : [])
        .map((i) => String(i || '').replace(/\r?\n/g, ' ').trim())
        .filter(Boolean)
        .map((i) => `- ${i}`);
      return `[deliverables${attrs}]\n${items.join('\n')}\n[/deliverables]`;
    }

    case 'timeline': {
      const attrs = attrStr('heading', block.heading);
      const steps = (Array.isArray(block.steps) ? block.steps : [])
        .map((s) => {
          const label = String((s && s.label) || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim();
          const duration = String((s && s.duration) || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim();
          if (!label) return null;
          return duration ? `- ${label} | ${duration}` : `- ${label}`;
        })
        .filter(Boolean);
      return `[timeline${attrs}]\n${steps.join('\n')}\n[/timeline]`;
    }

    case 'options': {
      const attrs = attrStr('heading', block.heading);
      const cards = (Array.isArray(block.items) ? block.items : [])
        .map((item) => {
          const name = String((item && item.name) || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim();
          if (!name) return null;
          const price = String((item && item.price) || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim();
          const rawTags = Array.isArray(item.tags)
            ? item.tags
            : String(item.tags || '')
                .split(',')
                .map((t) => t.trim())
                .filter(Boolean);
          const cleanTags = rawTags
            .map((t) => String(t).replace(/\|/g, '').trim())
            .filter((t) => t && t.toLowerCase() !== 'featured');
          if (item.featured) cleanTags.unshift('featured');

          const headerParts = [name, price, ...cleanTags];
          while (headerParts.length > 2 && !headerParts[headerParts.length - 1]) {
            headerParts.pop();
          }
          const header = `:: ${headerParts.join(' | ')}`;
          const body = String((item && item.body) || '').replace(/\r\n/g, '\n').trim();
          return body ? `${header}\n${body}` : header;
        })
        .filter(Boolean);
      return `[options${attrs}]\n${cards.join('\n\n')}\n[/options]`;
    }

    case 'pricing': {
      const attrs = attrStr('heading', block.heading);
      const lines = (Array.isArray(block.rows) ? block.rows : [])
        .map((r) => {
          const label = String((r && r.label) || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim();
          const amount = String((r && r.amount) || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim();
          if (!label || !amount) return null;
          return `${label} | ${amount}`;
        })
        .filter(Boolean);

      if (block.total && block.total.label && block.total.amount) {
        const tLabel = String(block.total.label).replace(/\|/g, '/').trim();
        const tAmount = String(block.total.amount).replace(/\|/g, '/').trim();
        if (tLabel && tAmount) {
          lines.push('---');
          lines.push(`${tLabel} | ${tAmount}`);
        }
      }
      return `[pricing${attrs}]\n${lines.join('\n')}\n[/pricing]`;
    }

    case 'agreement': {
      const attrs = attrStr('heading', block.heading);
      const body = Array.isArray(block.paragraphs)
        ? block.paragraphs.map((p) => String(p || '').trim()).filter(Boolean).join('\n\n')
        : String(block.body || '').replace(/\r\n/g, '\n').trim();
      return `[agreement${attrs}]\n${body}\n[/agreement]`;
    }

    case 'signature': {
      const attrs = attrStr('label', block.label || 'Authorized Signature');
      return `[signature${attrs}]\n[/signature]`;
    }

    case 'paymentplan':
      return '[paymentplan]\n[/paymentplan]';

    default:
      throw new Error(`Unsupported block type: ${block.type}`);
  }
}

/**
 * Serializes structured proposal builder blocks into canonical ProSign markup.
 * The server runs this and then validates + parses + renders the resulting markup.
 */
function serializeBuilderToMarkup(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error('Proposal builder requires at least one block.');
  }
  return blocks.map(serializeBlock).join('\n\n') + '\n';
}

/**
 * Converts parsed blocks into builder-friendly JSON for the Admin Proposal Builder UI.
 */
function blocksToBuilderData(blocks) {
  return (Array.isArray(blocks) ? blocks : []).map((b) => {
    switch (b.type) {
      case 'text':
      case 'cta':
        return { type: b.type, body: (b.paragraphs || []).join('\n\n') };
      case 'agreement':
        return { type: 'agreement', heading: b.heading || '', body: (b.paragraphs || []).join('\n\n') };
      case 'options':
        return {
          type: 'options',
          heading: b.heading || '',
          items: (b.items || []).map((item) => ({
            name: item.name || '',
            price: item.price || '',
            featured: Boolean(item.featured),
            tags: Array.isArray(item.tags) ? item.tags : [],
            body: item.body || '',
          })),
        };
      default:
        return { ...b };
    }
  });
}

module.exports = {
  serializeBlock,
  serializeBuilderToMarkup,
  blocksToBuilderData,
};
