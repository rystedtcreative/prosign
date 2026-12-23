#!/usr/bin/env node
'use strict';

/**
 * Populates a local development database with synthetic sample data
 * ("Example Studio" / "Ada Example", ada@example.com).
 * Never run against a production database.
 */

require('dotenv').config({ quiet: true });

if ((process.env.NODE_ENV || '').toLowerCase() === 'production') {
  console.error('Refusing to run fake seed when NODE_ENV=production.');
  process.exit(1);
}

const crypto = require('node:crypto');
const { createApp } = require('../app');

const SAMPLE_MARKUP = `[hero title="Brand & Website Strategy" client="Ada Example" date="2026-06-01"]
[/hero]

[section heading="Overview"]
[/section]

[text]
Example Studio will partner with Ada Example to design and launch a clear, fast website tailored to your audience.

**What Success Looks Like**

A focused site that communicates your services clearly and gives your team an easy workflow for ongoing updates.
[/text]

[deliverables heading="Core Deliverables"]
- Discovery workshop and site architecture
- Responsive page layouts and copy polish
- Production launch checklist and handoff guide
[/deliverables]

[timeline heading="Schedule"]
- Discovery & Messaging | Week 1
- Design & Review | Weeks 2-3
- Build & Launch | Week 4
[/timeline]

[options heading="Scope Options"]
:: Core Website Engagement | $4,500 | featured
Complete discovery, design, build, and launch of the core marketing site.

:: Editorial Copywriting Add-On | $1,200 | optional
Interview-driven copywriting for up to five key pages.

:: Monthly Maintenance Plan | $350/mo | monthly
Ongoing updates, uptime checks, and small content changes billed monthly after launch.
[/options]

[paymentplan]
[/paymentplan]

[agreement heading="Agreement Terms"]
This sample agreement text is a placeholder for local testing. Replace it with your firm's standard client terms.

Work begins upon mutual acceptance of this proposal. Either party may request scope revisions in writing before new work begins.
[/agreement]

[cta]
Ready to move forward? Select your preferred options and payment schedule below, then sign to accept.
[/cta]

[signature label="Client Acceptance Signature"]
[/signature]
`;

async function main() {
  const devSessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  const devHashSecret = process.env.HASH_SECRET || crypto.randomBytes(32).toString('hex');
  const devPassword = process.env.ADMIN_PASSWORD || crypto.randomBytes(18).toString('base64url');

  const ctx = createApp({
    env: {
      ...process.env,
      NODE_ENV: 'development',
      APP_URL: process.env.APP_URL || 'http://127.0.0.1:3000',
      ORG_NAME: process.env.ORG_NAME || 'Example Studio',
      ADMIN_PASSWORD: devPassword,
      SESSION_SECRET: devSessionSecret,
      HASH_SECRET: devHashSecret,
      MAIL_MODE: 'capture',
      MAIL_FROM: process.env.MAIL_FROM || 'Example Studio <proposals@example.com>',
      MAIL_NOTIFY: process.env.MAIL_NOTIFY || 'operator@example.com',
    },
  });

  try {
    const draft = ctx.services.proposals.createDraft({
      title: 'Brand & Website Strategy — Ada Example',
      markup: SAMPLE_MARKUP,
      by: 'seed',
    });

    const sentMarkup = SAMPLE_MARKUP
      .replace('title="Brand & Website Strategy"', 'title="Quarterly Advisory Retainer"')
      .replace('client="Ada Example"', 'client="Example Co"')
      .replaceAll('Ada Example', 'Example Co');

    const sent = ctx.services.proposals.createDraft({
      title: 'Quarterly Advisory Retainer — Example Co',
      markup: sentMarkup,
      by: 'seed',
    });

    await ctx.services.inviter.addSignerAndInvite(sent.id, {
      name: 'Ada Example',
      email: 'ada@example.com',
    });

    console.log(`Seeded draft proposal #${draft.id} and sent proposal #${sent.id} (captured email in ${ctx.services.mailer.captureFilePath}).`);
  } finally {
    ctx.close();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
