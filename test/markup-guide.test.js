'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { KNOWN_BLOCKS, BLOCK_ATTRS, validateMarkup, parseMarkup } = require('../services/parser');
const { MARKUP_BLOCKS, MARKUP_EXAMPLE } = require('../services/markup-guide');
const { WRITE_TOOLS } = require('../mcp/server');
const { startTestServer, TEST_API_WRITE, SAMPLE_MARKUP } = require('./helpers');

function warningsFor(markup) {
  const warnings = [];
  parseMarkup(markup, { warnings });
  return warnings;
}

function assertWarns(markup, pattern) {
  const warnings = warningsFor(markup);
  assert.ok(warnings.some((w) => pattern.test(w)), `expected ${pattern} in ${JSON.stringify(warnings)}`);
}

const createDraftTool = WRITE_TOOLS.find((t) => t.name === 'prosign_create_draft');

test('MCP markup guide documents every block and attribute the parser accepts, and no others', () => {
  assert.deepEqual(Object.keys(MARKUP_BLOCKS).sort(), [...KNOWN_BLOCKS].sort());
  const guide = createDraftTool.inputSchema.properties.markup.description;
  for (const tag of KNOWN_BLOCKS) {
    assert.ok(createDraftTool.description.includes(`[${tag}]`), `tool description omits [${tag}]`);
    const line = guide.split('\n').find((l) => l.startsWith(`[${tag}`));
    assert.ok(line, `markup guide omits [${tag}]`);
    const documented = [...line.slice(0, line.indexOf(']')).matchAll(/([a-z]+)="/g)].map((m) => m[1]);
    assert.deepEqual(documented, BLOCK_ATTRS[tag], `attributes documented for [${tag}]`);
  }
  assert.ok(guide.includes(MARKUP_EXAMPLE));
});

test('MCP markup example uses every block and parses without warnings', () => {
  validateMarkup(MARKUP_EXAMPLE);
  const warnings = [];
  const blocks = parseMarkup(MARKUP_EXAMPLE, { warnings });
  assert.deepEqual(warnings, []);
  assert.deepEqual([...new Set(blocks.map((b) => b.type))].sort(), [...KNOWN_BLOCKS].sort());
});

test('valid markup produces no warnings', () => {
  assert.deepEqual(warningsFor(SAMPLE_MARKUP), []);
  assert.deepEqual(warningsFor('[section heading="S"]\nPlain paragraph.\n[/section]'), []);
  assert.deepEqual(warningsFor('[section heading="S"]\n[text]\nNested.\n[/text]\n[/section]'), []);
  assert.deepEqual(warningsFor('[options]\n:: A | $1\nBody\n\n:: B | $2\n[/options]'), []);
});

test('text outside blocks is reported', () => {
  assertWarns('[text]\nHi\n[/text]\nLost sentence', /outside any block.*Lost sentence/);
  assertWarns('[section heading="S"]\nLost intro\n[text]\nHi\n[/text]\n[/section]', /outside any block.*Lost intro/);
  assertWarns('[HERO title="A"][/HERO]\n[text]\nHi\n[/text]', /outside any block.*HERO/);
});

test('content inside blocks that take none is reported', () => {
  for (const tag of ['hero title="A"', 'signature', 'paymentplan']) {
    assertWarns(`[${tag}]\nLost sentence\n[/${tag.split(' ')[0]}]`, /takes no inner content.*Lost sentence/);
  }
});

test('ignored lines are reported', () => {
  assertWarns('[deliverables]\n- One\n* Two\n[/deliverables]', /\[deliverables\].*ignored.*\* Two/);
  assertWarns('[timeline]\n- One | Week 1\nTwo\n[/timeline]', /\[timeline\].*ignored.*Two/);
  assertWarns('[pricing]\nA | $1\nDesign: $5,000\n[/pricing]', /\[pricing\].*ignored.*Design: \$5,000/);
});

test('empty blocks are reported', () => {
  for (const tag of ['text', 'cta', 'agreement', 'deliverables', 'timeline', 'options', 'pricing']) {
    assertWarns(`[${tag}]\n[/${tag}]`, new RegExp(`\\[${tag}\\] is empty`));
  }
});

test('option lines that do not start a card are reported', () => {
  assertWarns('[options]\n- Basic | $1,000\n- Pro | $2,000\n[/options]', /\[options\].*"::".*- Basic/);
  assertWarns('[options]\n:: Basic | $1,000\n  :: Pro | $2,000\n[/options]', /\[options\].*indented.*:: Pro/);
});

test('unknown and badly quoted attributes are reported', () => {
  assertWarns('[text heading="Lost"]\nHi\n[/text]', /\[text\].*unknown attribute "heading"/);
  assertWarns("[hero title='My Site'][/hero]", /\[hero\].*double quotes/);
  assertWarns("[hero title='Site'][/hero]", /\[hero\].*double quotes/);
});

test('POST /api/v1/proposals returns warnings beside the created draft', async () => {
  const srv = await startTestServer();
  try {
    const post = async (markup) => {
      const resp = await fetch(`${srv.baseUrl}/api/v1/proposals`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TEST_API_WRITE}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Warnings', markup }),
      });
      return { status: resp.status, body: await resp.json() };
    };

    const clean = await post(SAMPLE_MARKUP);
    assert.equal(clean.status, 201);
    assert.deepEqual(clean.body.warnings, []);
    assert.equal('warnings' in clean.body.proposal, false);

    const lossy = await post('[text]\nHi\n[/text]\n[scope]\nLost\n[/scope]');
    assert.equal(lossy.status, 201);
    assert.deepEqual(lossy.body.warnings, ['Skipped unknown block [scope]']);

    // Rejections list every valid block
    for (const markup of ['# Plain Markdown', '[text]\nUnclosed']) {
      const rejected = await post(markup);
      assert.equal(rejected.status, 422);
      for (const tag of KNOWN_BLOCKS) assert.ok(rejected.body.error.message.includes(`[${tag}]`), tag);
    }
  } finally {
    await srv.close();
  }
});
