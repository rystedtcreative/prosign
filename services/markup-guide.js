'use strict';

/**
 * Markup reference shown to agents in the MCP prosign_create_draft tool.
 * test/markup-guide.test.js fails if this drifts from the parser.
 */

const MARKUP_BLOCKS = Object.freeze({
  hero: '[hero title="..." client="..." date="YYYY-MM-DD"] No inner content. client sets the client name in the proposal list.',
  section: '[section heading="..."] A heading. May hold paragraphs or nested blocks, not a mix of both.',
  text: '[text] Paragraphs separated by blank lines.',
  cta: '[cta] Highlighted callout. Paragraphs separated by blank lines.',
  deliverables: '[deliverables heading="..."] One "- Item" per line. No other bullet style works.',
  timeline: '[timeline heading="..."] One "- Phase | Duration" per line.',
  options:
    '[options heading="..."] Cards the client can select. Each starts with an unindented ":: Name | $Price | tag" line, followed by its description. Tags are optional: featured (badge), optional (add-on, not in the default total), monthly, yearly or annual (recurring, not in the total). Use a distinct name for each option.',
  pricing:
    '[pricing heading="..."] One "Label | $Amount" per line, then a "---" line, then the "Total | $Amount" line. This total overrides the options sum as the proposal amount.',
  agreement: '[agreement heading="..."] Terms, as paragraphs. Use only terms the firm supplied; never invent legal wording.',
  signature: '[signature label="..."] No inner content. Renders the consent and signing form. Include exactly one, last.',
  paymentplan: '[paymentplan] No attributes or inner content. Renders the payment plans the firm configured.',
});

const MARKUP_EXAMPLE = `[hero title="Website Redesign" client="Acme Example LLC" date="2026-07-01"]
[/hero]

[section heading="Overview"]
[/section]

[text]
We will redesign your marketing website.

**Goals**

Faster pages and *clearer* messaging.
[/text]

[deliverables heading="Deliverables"]
- Site architecture
- Production launch
[/deliverables]

[timeline heading="Schedule"]
- Discovery | Week 1
- Build | Weeks 2-3
[/timeline]

[options heading="Choose Scope"]
:: Core Site | $3,000 | featured
Everything needed for launch.

:: Copywriting | $1,000 | optional
Interview-based copywriting.

:: Hosting | $200/mo | monthly
Managed hosting.
[/options]

[pricing heading="Summary"]
Design | $1,000
Build | $2,000
---
Total | $3,000
[/pricing]

[paymentplan]
[/paymentplan]

[agreement heading="Terms"]
Terms supplied by the firm.
[/agreement]

[cta]
Choose your options, then sign below.
[/cta]

[signature label="Client Signature"]
[/signature]`;

const MARKUP_GUIDE = `ProSign block markup: a sequence of [name attr="value"] ... [/name] blocks.

Rules:
- Every block needs its closing tag. Block names are lowercase.
- Attribute values use double quotes and cannot contain " or ].
- Text outside a block is dropped, and so are unknown blocks.
- Only [section] can contain other blocks.
- Inline formatting is limited to **bold**, *italic* and [label](https://...). A paragraph that is entirely **bold** becomes a subheading. HTML is escaped, and other Markdown is not supported.

Blocks (use only those the proposal needs):
${Object.values(MARKUP_BLOCKS).join('\n')}

Example using every block:
${MARKUP_EXAMPLE}`;

module.exports = { MARKUP_BLOCKS, MARKUP_EXAMPLE, MARKUP_GUIDE };
