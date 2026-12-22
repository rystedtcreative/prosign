'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateMarkup,
  parseMarkup,
  parseAmountCents,
  extractMeta,
  computeSelectionBaseCents,
} = require('../services/parser');
const { serializeBuilderToMarkup, blocksToBuilderData } = require('../services/serializer');
const { renderBlocks } = require('../services/renderer');
const { startTestServer, CookieClient } = require('./helpers');

test('parser escapes XSS, blocks javascript: links, skips unknown blocks, and validates balanced tags', () => {
  const malicious = `[hero title="Test <script>alert(1)</script>" client="<b>Client</b>" date="2026-01-01"]
[/hero]
[section heading="<img src=x onerror=alert(1)>"]
[/section]
[text]
Hello [click me](javascript:alert(1)) and [safe link](https://example.com) and **bold** and *italic*.

**Standalone Subhead**
[/text]
[step title="Excluded Contractor Step"]
ignored
[/step]
[bankinfo heading="Excluded"]
[/bankinfo]
[upload label="Excluded"]
[/upload]`;

  validateMarkup(malicious);
  const warnings = [];
  const blocks = parseMarkup(malicious, { warnings });

  assert.equal(blocks.some((b) => ['step', 'bankinfo', 'upload'].includes(b.type)), false);
  assert.equal(warnings.length, 3);

  const html = renderBlocks(blocks, { proposalId: 1 });
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes('href="https://example.com"'));
  assert.ok(html.includes('<h4 class="prop-subhead">Standalone Subhead</h4>'));

  assert.throws(() => validateMarkup('[hero title="Oops"]\n[text]\nHello\n[/text]'), /Unbalanced/);
});

test('option totals exclude optional & recurring tags, and pricing total overrides options sum', () => {
  assert.equal(parseAmountCents('$3,500'), 350000);
  assert.equal(parseAmountCents('$12.99'), 1299);
  assert.equal(parseAmountCents('TBD'), null);

  const optionsOnly = parseMarkup(`[hero title="A" client="Beta Co" date="2026-01-01"][/hero]
[options]
:: Core Package | $2,500 | featured
Core work
:: Discovery | $500
Kickoff
:: Optional Add-On | $1,000
Extra
:: SEO Extra | $800 | optional
Tagged optional
:: Hosting | $200/mo | monthly
Monthly fee
:: Support | $1,200/yr | annual
Annual fee
[/options]`);

  const meta1 = extractMeta(optionsOnly);
  assert.equal(meta1.client_name, 'Beta Co');
  assert.equal(meta1.amount_cents, 300000); // $2,500 + $500 only

  // When signer explicitly chooses optional add-on, server includes it in selection base (still skips recurring)
  const sel = computeSelectionBaseCents(optionsOnly, ['Core Package', 'SEO Extra', 'Hosting', 'Spoofed Item']);
  assert.deepEqual(sel.validOptions, ['Core Package', 'SEO Extra', 'Hosting']);
  assert.equal(sel.baseCents, 330000); // $2,500 + $800; monthly excluded from lump-sum base

  // Pricing block with --- total overrides options sum
  const withPricing = parseMarkup(`[options]
:: Core | $2,000
[/options]
[pricing]
Phase 1 | $2,000
Phase 2 | $2,500
---
Total | $4,500
[/pricing]`);
  assert.equal(extractMeta(withPricing).amount_cents, 450000);
});

test('proposal builder builds fixture without block syntax, round-trips markup, and rejects save after invite (409)', async () => {
  const srv = await startTestServer();
  try {
    const client = new CookieClient(srv.baseUrl);
    await client.loginAdmin({ totpSecret: srv.env.ADMIN_TOTP_SECRET });
    const { csrf } = await client.extractCsrf('/admin/proposals/new');

    const builderBlocks = [
      { type: 'hero', title: 'Builder <script>x</script> Title', client: 'Builder Client', date: '2026-08-01' },
      { type: 'section', heading: 'Scope of Work' },
      { type: 'text', body: 'First paragraph.\n\nSecond paragraph.' },
      { type: 'deliverables', heading: 'Deliverables', items: ['Item A', 'Item B'] },
      { type: 'timeline', heading: 'Schedule', steps: [{ label: 'Kickoff', duration: 'Week 1' }] },
      {
        type: 'options',
        heading: 'Options',
        items: [
          { name: 'Base Build', price: '$5,000', featured: true, tags: [], body: 'Core delivery.' },
          { name: 'Care Plan', price: '$300/mo', featured: false, tags: ['monthly'], body: 'Monthly support.' },
        ],
      },
      { type: 'pricing', heading: 'Summary', rows: [{ label: 'Base Build', amount: '$5,000' }], total: { label: 'Total', amount: '$5,000' } },
      { type: 'paymentplan' },
      { type: 'agreement', heading: 'Terms', body: 'Standard placeholder terms.' },
      { type: 'cta', body: 'Ready to begin?' },
      { type: 'signature', label: 'Client Approval' },
    ];

    // 1. Live preview via builder endpoint escapes script tags and returns canonical markup
    const prevResp = await client.request('/admin/builder/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Accept: 'application/json' },
      body: JSON.stringify({ mode: 'builder', title: 'Builder Fixture', blocks: builderBlocks }),
    });
    assert.equal(prevResp.status, 200);
    const prevJson = await prevResp.json();
    assert.ok(prevJson.ok);
    assert.ok(!prevJson.preview_html.includes('<script>x</script>'));
    assert.ok(prevJson.preview_html.includes('&lt;script&gt;x&lt;/script&gt;'));

    // 2. Round-trip parse returns equivalent builder blocks
    const parseResp = await client.request('/admin/builder/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Accept: 'application/json' },
      body: JSON.stringify({ markup: prevJson.markup }),
    });
    assert.equal(parseResp.status, 200);
    const parsedJson = await parseResp.json();
    assert.equal(parsedJson.blocks.length, builderBlocks.length);
    assert.deepEqual(
      serializeBuilderToMarkup(parsedJson.blocks),
      serializeBuilderToMarkup(blocksToBuilderData(parseMarkup(prevJson.markup)))
    );

    // 3. Create draft via builder POST
    const createResp = await client.request('/admin/proposals', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrf,
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json',
      },
      body: JSON.stringify({ mode: 'builder', title: 'Builder Fixture', blocks: builderBlocks }),
    });
    assert.equal(createResp.status, 201);
    const created = await createResp.json();
    assert.ok(created.ok && created.id);

    // 4. Send first invite -> freezes proposal
    await srv.ctx.services.inviter.addSignerAndInvite(created.id, {
      name: 'Ada Example',
      email: 'ada@example.com',
    });

    // 5. Builder save after invite is refused with 409 Conflict
    const editResp = await client.request(`/admin/proposals/${created.id}/edit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrf,
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json',
      },
      body: JSON.stringify({ mode: 'builder', title: 'Tampered', blocks: builderBlocks }),
    });
    assert.equal(editResp.status, 409);
  } finally {
    await srv.close();
  }
});
