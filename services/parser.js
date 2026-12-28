'use strict';

const { BLOCK_ATTRS, lintBlock, lintOutsideText } = require('./markup-lint');

const KNOWN_BLOCKS = new Set([
  'hero',
  'section',
  'text',
  'cta',
  'deliverables',
  'timeline',
  'options',
  'pricing',
  'agreement',
  'signature',
  'paymentplan',
]);

const VALID_BLOCKS_HINT = `Valid blocks: ${[...KNOWN_BLOCKS].map((t) => `[${t}]`).join(', ')}. Each needs a closing tag, such as [text]...[/text].`;

const RECURRING_TAGS = new Set(['monthly', 'yearly', 'annual']);

function parseAttrs(attrString) {
  const attrs = {};
  const re = /([a-z][a-z0-9_-]*)=(?:"([^"]*)"|(\S+))/gi;
  let m;
  while ((m = re.exec(attrString || '')) !== null) {
    attrs[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  }
  return attrs;
}

function splitParagraphs(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .trim()
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * Validates that every known block tag has balanced open and close tags.
 * Throws an Error with details when mismatched.
 */
function validateMarkup(markup) {
  if (typeof markup !== 'string') {
    throw new Error('Proposal markup must be a string.');
  }
  const src = markup.replace(/\r\n/g, '\n');
  const opens = new Map();
  const closes = new Map();

  const openRe = /\[([a-z]+)(?:\s[^\]]*)?\]/g;
  const closeRe = /\[\/([a-z]+)\]/g;

  let m;
  while ((m = openRe.exec(src)) !== null) {
    const tag = m[1];
    if (KNOWN_BLOCKS.has(tag)) {
      opens.set(tag, (opens.get(tag) || 0) + 1);
    }
  }
  while ((m = closeRe.exec(src)) !== null) {
    const tag = m[1];
    if (KNOWN_BLOCKS.has(tag)) {
      closes.set(tag, (closes.get(tag) || 0) + 1);
    }
  }

  const mismatches = [];
  const allTags = new Set([...opens.keys(), ...closes.keys()]);
  for (const tag of allTags) {
    const o = opens.get(tag) || 0;
    const c = closes.get(tag) || 0;
    if (o !== c) {
      mismatches.push(`[${tag}]: ${o} open, ${c} close`);
    }
  }

  if (mismatches.length > 0) {
    throw new Error(`Unbalanced proposal markup blocks: ${mismatches.join('; ')}. ${VALID_BLOCKS_HINT}`);
  }
}

function parseOptionsInner(inner) {
  const normalized = String(inner || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const chunks = normalized.split(/^::/m).map((c) => c.trim()).filter(Boolean);
  const items = [];
  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    const headerParts = lines[0].split('|').map((p) => p.trim());
    const name = headerParts[0] || '';
    if (!name) continue;
    const price = headerParts[1] || '';
    const rawTags = headerParts.slice(2).filter(Boolean);
    let featured = false;
    const tags = [];
    for (const tag of rawTags) {
      if (tag.toLowerCase() === 'featured') {
        featured = true;
      } else {
        tags.push(tag);
      }
    }
    const body = lines.slice(1).join('\n').trim();
    items.push({ name, price, featured, tags, body });
  }
  return items;
}

function parsePricingInner(inner) {
  const lines = String(inner || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const rows = [];
  let total = null;
  let inTotal = false;

  for (const line of lines) {
    if (/^-{3,}$/.test(line)) {
      inTotal = true;
      continue;
    }
    const parts = line.split('|').map((p) => p.trim());
    if (parts.length < 2) continue;
    const entry = { label: parts[0], amount: parts.slice(1).join(' | ') };
    if (inTotal) {
      total = entry;
    } else {
      rows.push(entry);
    }
  }

  return { rows, total };
}

function parseDeliverablesInner(inner) {
  return String(inner || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- '))
    .map((l) => l.slice(2).trim())
    .filter(Boolean);
}

function parseTimelineInner(inner) {
  const lines = String(inner || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- '));

  const steps = [];
  for (const line of lines) {
    const content = line.slice(2).trim();
    const parts = content.split('|').map((p) => p.trim());
    const label = parts[0] || '';
    const duration = parts[1] || '';
    if (label) {
      steps.push({ label, duration });
    }
  }
  return steps;
}

/**
 * Parses ProSign block markup into an ordered array of typed block objects.
 * Unknown blocks (including excluded contractor blocks) are skipped with a warning.
 * Content that is dropped or likely misread is also reported in `warnings`.
 */
function parseMarkup(markup, { warnings = [] } = {}) {
  const { blocks, outside } = parseBlocks(String(markup || '').replace(/\r\n/g, '\n'), warnings);
  lintOutsideText(outside, warnings);
  return blocks;
}

function parseBlocks(src, warnings) {
  const blockRe = new RegExp('\\[([a-z]+)([^\\]]*)\\]([\\s\\S]*?)\\[\\/\\1\\]', 'g');
  const blocks = [];
  let outside = '';
  let lastIndex = 0;
  let m;

  while ((m = blockRe.exec(src)) !== null) {
    outside += `${src.slice(lastIndex, m.index)}\n`;
    lastIndex = blockRe.lastIndex;
    const tag = m[1];
    const attrs = parseAttrs(m[2]);
    const inner = m[3];

    if (!KNOWN_BLOCKS.has(tag)) {
      warnings.push(`Skipped unknown block [${tag}]`);
      continue;
    }

    lintBlock(tag, m[2], inner, warnings);

    switch (tag) {
      case 'hero':
        blocks.push({
          type: 'hero',
          title: attrs.title || '',
          client: attrs.client || '',
          date: attrs.date || '',
        });
        break;

      case 'section': {
        blocks.push({
          type: 'section',
          heading: attrs.heading || '',
        });
        const trimmed = inner.trim();
        if (trimmed) {
          const nested = parseBlocks(trimmed, warnings);
          if (nested.blocks.length > 0) {
            blocks.push(...nested.blocks);
            lintOutsideText(nested.outside, warnings);
          } else {
            const paragraphs = splitParagraphs(trimmed);
            if (paragraphs.length > 0) {
              blocks.push({ type: 'text', paragraphs });
            }
          }
        }
        break;
      }

      case 'text':
        blocks.push({
          type: 'text',
          paragraphs: splitParagraphs(inner),
        });
        break;

      case 'cta':
        blocks.push({
          type: 'cta',
          paragraphs: splitParagraphs(inner),
        });
        break;

      case 'deliverables':
        blocks.push({
          type: 'deliverables',
          heading: attrs.heading || '',
          items: parseDeliverablesInner(inner),
        });
        break;

      case 'timeline':
        blocks.push({
          type: 'timeline',
          heading: attrs.heading || '',
          steps: parseTimelineInner(inner),
        });
        break;

      case 'options':
        blocks.push({
          type: 'options',
          heading: attrs.heading || '',
          items: parseOptionsInner(inner),
        });
        break;

      case 'pricing': {
        const { rows, total } = parsePricingInner(inner);
        blocks.push({
          type: 'pricing',
          heading: attrs.heading || '',
          rows,
          total,
        });
        break;
      }

      case 'agreement':
        blocks.push({
          type: 'agreement',
          heading: attrs.heading || '',
          paragraphs: splitParagraphs(inner),
        });
        break;

      case 'signature':
        blocks.push({
          type: 'signature',
          label: attrs.label || 'Authorized Signature',
        });
        break;

      case 'paymentplan':
        blocks.push({
          type: 'paymentplan',
        });
        break;
    }
  }

  outside += src.slice(lastIndex);
  return { blocks, outside };
}

function parseAmountCents(value) {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  if (!str) return null;
  const cleaned = str.replace(/[^\d.]/g, '');
  if (!cleaned || !/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

function isOptionalOption(item) {
  if (!item) return false;
  if (/optional/i.test(item.name || '')) return true;
  return Array.isArray(item.tags) && item.tags.some((t) => String(t).trim().toLowerCase() === 'optional');
}

function isRecurringOption(item) {
  if (!item || !Array.isArray(item.tags)) return false;
  return item.tags.some((t) => RECURRING_TAGS.has(String(t).trim().toLowerCase()));
}

function collectOptionItems(blocks) {
  const items = [];
  for (const b of blocks || []) {
    if (b.type === 'options' && Array.isArray(b.items)) {
      items.push(...b.items);
    }
  }
  return items;
}

function sumIncludedOptionsCents(blocks) {
  const items = collectOptionItems(blocks);
  let sum = 0;
  let foundAny = false;
  for (const item of items) {
    if (isOptionalOption(item) || isRecurringOption(item)) continue;
    const cents = parseAmountCents(item.price);
    if (cents !== null) {
      sum += cents;
      foundAny = true;
    }
  }
  return foundAny ? sum : null;
}

/**
 * Extracts list metadata (client_name, amount_cents, has_payment_plan, has_options) from parsed blocks.
 * Headline amount is the pricing total when present, otherwise sum of included options.
 */
function extractMeta(blocks) {
  const list = Array.isArray(blocks) ? blocks : [];
  const hero = list.find((b) => b.type === 'hero');
  const clientName = hero && hero.client ? hero.client.trim() || null : null;

  let amountCents = null;
  const pricingWithTotal = [...list].reverse().find((b) => b.type === 'pricing' && b.total);
  if (pricingWithTotal) {
    amountCents = parseAmountCents(pricingWithTotal.total.amount);
  }
  if (amountCents === null) {
    amountCents = sumIncludedOptionsCents(list);
  }

  return {
    client_name: clientName,
    amount_cents: amountCents,
    has_options: list.some((b) => b.type === 'options' && b.items.length > 0),
    has_payment_plan: list.some((b) => b.type === 'paymentplan'),
  };
}

/**
 * Computes the server-trusted base amount (in cents) for a signer's selected option names.
 * - If the proposal has option cards, only known options from the frozen markup are accepted;
 *   non-recurring selected options are summed (even optional add-ons if explicitly selected by the signer).
 * - If the proposal has no option cards, falls back to the proposal's headline amount_cents.
 */
function computeSelectionBaseCents(blocks, selectedOptionNames) {
  const allOptions = collectOptionItems(blocks);
  if (allOptions.length === 0) {
    const meta = extractMeta(blocks);
    return {
      validOptions: [],
      baseCents: meta.amount_cents || 0,
      recurringSummary: [],
    };
  }

  const byName = new Map();
  for (const item of allOptions) {
    byName.set(item.name, item);
  }

  const requested = Array.isArray(selectedOptionNames) ? selectedOptionNames : [];
  const validOptions = [];
  const seen = new Set();
  let baseCents = 0;
  const recurringSummary = [];

  for (const rawName of requested) {
    const name = String(rawName || '').trim();
    if (!name || seen.has(name)) continue;
    const item = byName.get(name);
    if (!item) continue;
    seen.add(name);
    validOptions.push(item.name);
    const cents = parseAmountCents(item.price);
    if (isRecurringOption(item)) {
      recurringSummary.push({ name: item.name, price: item.price, tags: item.tags });
    } else if (cents !== null) {
      baseCents += cents;
    }
  }

  return { validOptions, baseCents, recurringSummary };
}

module.exports = {
  KNOWN_BLOCKS,
  BLOCK_ATTRS,
  VALID_BLOCKS_HINT,
  RECURRING_TAGS,
  parseAttrs,
  validateMarkup,
  parseMarkup,
  parseAmountCents,
  isOptionalOption,
  isRecurringOption,
  collectOptionItems,
  sumIncludedOptionsCents,
  extractMeta,
  computeSelectionBaseCents,
};
