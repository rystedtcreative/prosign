'use strict';

const { isOptionalOption, isRecurringOption, parseAmountCents, collectOptionItems, extractMeta } = require('./parser');
const { formatCents, calculatePlan } = require('./plans');

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Escapes HTML first, then enables safe inline formatting:
 * - [label](https://...) or [label](http://...) links only (blocks javascript:/data:)
 * - **bold**
 * - *italic*
 * - newlines -> <br>
 */
function md(str) {
  return esc(str)
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)\n]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/\n/g, '<br>');
}

function renderParagraph(str) {
  const trimmed = String(str || '').trim();
  const subhead = trimmed.match(/^\*\*([^*\n]+)\*\*$/);
  if (subhead) {
    return `<h4 class="prop-subhead">${esc(subhead[1])}</h4>`;
  }
  return `<p>${md(trimmed)}</p>`;
}

function renderHero(block) {
  const metaParts = [];
  if (block.client) {
    metaParts.push(`<span class="prop-hero__meta-item"><span class="prop-hero__meta-label">Prepared for</span> <strong>${esc(block.client)}</strong></span>`);
  }
  if (block.date) {
    metaParts.push(`<span class="prop-hero__meta-item"><span class="prop-hero__meta-label">Date</span> <strong>${esc(block.date)}</strong></span>`);
  }
  return `<header class="prop-hero fade-up">
  <h1 class="prop-hero__title">${esc(block.title)}</h1>
  ${metaParts.length ? `<div class="prop-hero__meta">${metaParts.join('')}</div>` : ''}
</header>`;
}

function renderSection(block) {
  return `<div class="prop-section-divider fade-up">
  <h2 class="prop-section-divider__heading">${esc(block.heading)}</h2>
</div>`;
}

function renderText(block) {
  const inner = (block.paragraphs || []).map(renderParagraph).join('\n  ');
  return `<div class="prop-text fade-up">\n  ${inner}\n</div>`;
}

function renderCta(block) {
  const inner = (block.paragraphs || []).map(renderParagraph).join('\n  ');
  return `<div class="prop-cta fade-up">\n  ${inner}\n</div>`;
}

function renderDeliverables(block) {
  const heading = block.heading ? `<h3 class="prop-block-heading">${esc(block.heading)}</h3>\n  ` : '';
  const items = (block.items || [])
    .map((item) => `<li class="prop-deliverables__item">${md(item)}</li>`)
    .join('\n    ');
  return `<div class="prop-deliverables fade-up">
  ${heading}<ul class="prop-deliverables__list">
    ${items}
  </ul>
</div>`;
}

function renderTimeline(block) {
  const heading = block.heading ? `<h3 class="prop-block-heading">${esc(block.heading)}</h3>\n  ` : '';
  const rows = (block.steps || [])
    .map(
      (step, idx) => `<li class="prop-timeline__item">
      <span class="prop-timeline__num">${idx + 1}</span>
      <span class="prop-timeline__label">${md(step.label)}</span>
      ${step.duration ? `<span class="prop-timeline__duration">${esc(step.duration)}</span>` : ''}
    </li>`
    )
    .join('\n    ');
  return `<div class="prop-timeline fade-up">
  ${heading}<ol class="prop-timeline__list">
    ${rows}
  </ol>
</div>`;
}

function defaultSelectedOptionState(items) {
  let sum = 0;
  const recurring = [];
  for (const item of items || []) {
    if (isOptionalOption(item)) continue;
    if (isRecurringOption(item)) {
      recurring.push(`${item.name} (${item.price})`);
      continue;
    }
    const cents = parseAmountCents(item.price);
    if (cents !== null) sum += cents;
  }
  let label = formatCents(sum);
  if (recurring.length > 0) {
    label += ` + ${recurring.join(', ')}`;
  }
  return { baseCents: sum, label };
}

function defaultPlanSummaryText(plans, baseCents) {
  const planList = Array.isArray(plans) && plans.length ? plans : [{ id: 'full', label: 'Pay in Full', fee: 0, months: 0 }];
  try {
    const computed = calculatePlan({ baseCents, planId: planList[0].id, plans: planList });
    let text = `${computed.plan_label}: Total ${formatCents(computed.total_cents)}`;
    if (computed.fee_cents > 0) {
      text += ` (includes ${formatCents(computed.fee_cents)} plan fee)`;
    }
    if (computed.months > 0 && computed.per_month_cents > 0) {
      text += ` — ${computed.months} monthly payments of ${formatCents(computed.per_month_cents)}`;
    }
    return text;
  } catch {
    return '';
  }
}

function defaultPreviewBaseCents(blocks) {
  const items = collectOptionItems(blocks);
  if (items.length > 0) {
    return defaultSelectedOptionState(items).baseCents;
  }
  const meta = extractMeta(blocks);
  return meta.amount_cents || 0;
}

function renderOptions(block, { proposalId = 'draft' } = {}) {
  const heading = block.heading ? `<h3 class="prop-block-heading">${esc(block.heading)}</h3>\n  ` : '';
  const selectedTotal = defaultSelectedOptionState(block.items).label;
  const cards = (block.items || [])
    .map((item) => {
      const optional = isOptionalOption(item);
      const recurring = isRecurringOption(item);
      const cents = parseAmountCents(item.price);
      const defaultSelected = !optional;
      const featuredBadge = item.featured ? '<span class="prop-badge prop-badge--accent">Recommended</span>' : '';
      const tagBadges = (item.tags || [])
        .map((t) => `<span class="prop-badge">${esc(t)}</span>`)
        .join('');
      const bodyHtml = item.body
        ? `<div class="prop-option-card__body">${item.body.split(/\n{2,}/).map(renderParagraph).join('')}</div>`
        : '';

      return `<div class="prop-option-card${defaultSelected ? ' is-selected' : ''}${item.featured ? ' is-featured' : ''}"
      role="button"
      tabindex="0"
      aria-pressed="${defaultSelected ? 'true' : 'false'}"
      data-option="${esc(item.name)}"
      data-price="${esc(item.price)}"
      data-cents="${cents !== null ? cents : ''}"
      data-optional="${optional ? 'true' : 'false'}"
      data-recurring="${recurring ? 'true' : 'false'}">
      <div class="prop-option-card__head">
        <div class="prop-option-card__title-row">
          <span class="prop-option-card__check" aria-hidden="true"></span>
          <span class="prop-option-card__name">${esc(item.name)}</span>
        </div>
        ${item.price ? `<span class="prop-option-card__price">${esc(item.price)}</span>` : ''}
      </div>
      ${featuredBadge || tagBadges ? `<div class="prop-option-card__tags">${featuredBadge}${tagBadges}</div>` : ''}
      ${bodyHtml}
    </div>`;
    })
    .join('\n    ');

  return `<div class="prop-options fade-up" data-proposal-id="${esc(proposalId)}">
  ${heading}<p class="prop-options__hint">Select the options you wish to include in this agreement.</p>
  <div class="prop-options__grid">
    ${cards}
  </div>
  <div class="prop-options__total" aria-live="polite">
    <span class="prop-options__total-label">Selected Total</span>
    <span class="prop-options__total-value" data-options-total>${esc(selectedTotal)}</span>
  </div>
</div>`;
}

function renderPricing(block) {
  const heading = block.heading ? `<h3 class="prop-block-heading">${esc(block.heading)}</h3>\n  ` : '';
  const rows = (block.rows || [])
    .map(
      (r) => `<tr>
        <td class="prop-pricing__label">${md(r.label)}</td>
        <td class="prop-pricing__amount">${esc(r.amount)}</td>
      </tr>`
    )
    .join('\n      ');
  const totalRow = block.total
    ? `<tfoot>
      <tr class="prop-pricing__total">
        <th scope="row">${md(block.total.label)}</th>
        <td class="prop-pricing__amount">${esc(block.total.amount)}</td>
      </tr>
    </tfoot>`
    : '';
  return `<div class="prop-pricing fade-up">
  ${heading}<table class="prop-pricing__table">
    <tbody>
      ${rows}
    </tbody>
    ${totalRow}
  </table>
</div>`;
}

function renderAgreement(block) {
  const heading = block.heading ? `<h3 class="prop-block-heading">${esc(block.heading)}</h3>\n  ` : '';
  const inner = (block.paragraphs || []).map(renderParagraph).join('\n  ');
  return `<div class="prop-agreement fade-up">
  ${heading}<div class="prop-agreement__body">
    ${inner}
  </div>
</div>`;
}

function renderPaymentPlan(plans, { baseCents = 0 } = {}) {
  const planList = Array.isArray(plans) && plans.length ? plans : [{ id: 'full', label: 'Pay in Full', fee: 0, months: 0, description: '' }];
  const summaryText = defaultPlanSummaryText(planList, baseCents);
  const cards = planList
    .map((p, idx) => {
      const selected = idx === 0;
      const feeLabel = p.fee > 0 ? `+${Math.round(p.fee * 10000) / 100}% fee` : 'No fee';
      const schedule = p.months > 0 ? `${p.months} monthly payments` : 'Single payment';
      return `<div class="prop-plan-card${selected ? ' is-selected' : ''}"
      role="radio"
      tabindex="0"
      aria-checked="${selected ? 'true' : 'false'}"
      data-plan-id="${esc(p.id)}"
      data-plan-label="${esc(p.label)}"
      data-plan-fee="${esc(String(p.fee))}"
      data-plan-months="${esc(String(p.months))}">
      <div class="prop-plan-card__head">
        <span class="prop-plan-card__radio" aria-hidden="true"></span>
        <span class="prop-plan-card__label">${esc(p.label)}</span>
        <span class="prop-badge">${esc(feeLabel)}</span>
      </div>
      <div class="prop-plan-card__meta">${esc(schedule)}</div>
      ${p.description ? `<p class="prop-plan-card__desc">${esc(p.description)}</p>` : ''}
    </div>`;
    })
    .join('\n    ');

  return `<div class="prop-payment-plan fade-up" data-payment-plan-block="true">
  <h3 class="prop-block-heading">Payment Plan Selection</h3>
  <p class="prop-payment-plan__note">Your selection is recorded as part of the signed agreement. No payment is charged on this page.</p>
  <div class="prop-plan-grid" role="radiogroup" aria-label="Payment plan">
    ${cards}
  </div>
  <div class="prop-plan-summary" data-plan-summary aria-live="polite">${esc(summaryText)}</div>
</div>`;
}

function renderSignature(block, { consent } = {}) {
  const consentDisclosure = consent
    ? `<details class="prop-consent-disclosure" open>
      <summary>Electronic Transaction Disclosure <span class="prop-consent-version">(${esc(consent.versionId)})</span></summary>
      <div class="prop-consent-disclosure__body">${consent.bodyHtml}</div>
    </details>`
    : '';

  const electronicLabel = consent
    ? consent.electronicLabel
    : 'I consent to conduct this signing transaction electronically.';
  const intentLabel = consent
    ? consent.intentLabel
    : 'I intend my drawn signature and typed name to serve as my electronic signature.';

  return `<div class="prop-signature fade-up" data-signature-block="true">
  <h2 class="prop-sig__title">${esc(block.label || 'Authorized Signature')}</h2>
  ${consentDisclosure}
  <div class="prop-sig__panel" data-sig-panel>
    <div class="prop-sig__fields">
      <div class="prop-field">
        <label for="sig-name">Full Legal Name (must match invited signer)</label>
        <input id="sig-name" name="signer_name" type="text" autocomplete="name" required placeholder="Type your full name">
      </div>
      <div class="prop-field">
        <label for="sig-date">Date</label>
        <input id="sig-date" type="text" readonly>
      </div>
    </div>

    <div class="prop-field">
      <div class="prop-sig__canvas-header">
        <label for="sig-canvas">Draw Your Signature</label>
        <button type="button" class="btn btn--ghost btn--sm" data-sig-clear>Clear</button>
      </div>
      <div class="prop-sig__canvas-wrap">
        <canvas id="sig-canvas" class="prop-sig__canvas" width="960" height="240" aria-label="Signature drawing pad"></canvas>
      </div>
    </div>

    <div class="prop-sig__consents">
      <label class="prop-checkbox">
        <input type="checkbox" id="consent-electronic" name="consent_electronic">
        <span>${esc(electronicLabel)}</span>
      </label>
      <label class="prop-checkbox">
        <input type="checkbox" id="consent-intent" name="consent_intent">
        <span>${esc(intentLabel)}</span>
      </label>
    </div>

    <div class="prop-sig__error" data-sig-error role="alert" hidden></div>

    <div class="prop-sig__actions">
      <button type="button" class="btn btn--primary" data-sig-submit disabled>Sign Proposal</button>
    </div>
  </div>
</div>`;
}

/**
 * Renders parsed blocks to escaped HTML.
 */
function renderBlocks(blocks, { proposalId = 'draft', plans = [], consent = null } = {}) {
  const parts = [];
  const previewBaseCents = defaultPreviewBaseCents(blocks);
  for (const block of blocks || []) {
    switch (block.type) {
      case 'hero':
        parts.push(renderHero(block));
        break;
      case 'section':
        parts.push(renderSection(block));
        break;
      case 'text':
        parts.push(renderText(block));
        break;
      case 'cta':
        parts.push(renderCta(block));
        break;
      case 'deliverables':
        parts.push(renderDeliverables(block));
        break;
      case 'timeline':
        parts.push(renderTimeline(block));
        break;
      case 'options':
        parts.push(renderOptions(block, { proposalId }));
        break;
      case 'pricing':
        parts.push(renderPricing(block));
        break;
      case 'agreement':
        parts.push(renderAgreement(block));
        break;
      case 'paymentplan':
        parts.push(renderPaymentPlan(plans, { baseCents: previewBaseCents }));
        break;
      case 'signature':
        parts.push(renderSignature(block, { consent }));
        break;
    }
  }
  return parts.join('\n\n');
}

/**
 * Locates matching <div>...</div> bounds starting at a specific opening marker.
 */
function findDivBlockBounds(html, startIndex) {
  if (startIndex < 0) return null;
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = startIndex;
  let depth = 0;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    if (m[0].startsWith('</')) {
      depth--;
      if (depth === 0) {
        return { start: startIndex, end: tagRe.lastIndex };
      }
    } else {
      depth++;
    }
  }
  return null;
}

function replaceDivMatching(html, marker, replacement) {
  let out = String(html || '');
  let searchFrom = 0;
  while (true) {
    const idx = out.indexOf(marker, searchFrom);
    if (idx === -1) break;
    const bounds = findDivBlockBounds(out, idx);
    if (!bounds) break;
    out = out.slice(0, bounds.start) + replacement + out.slice(bounds.end);
    searchFrom = bounds.start + replacement.length;
  }
  return out;
}

/**
 * Replaces interactive blocks (options, payment plan, signature pad) with static summaries
 * for executed PDFs, signed views, and confirmation emails.
 */
function renderStaticProposalBody(frozenHtml, state = {}) {
  let html = String(frozenHtml || '');

  const hasSelectedOptions = Array.isArray(state.selectedOptions) && state.selectedOptions.length > 0;
  if (state.signed || hasSelectedOptions) {
    const itemsHtml = hasSelectedOptions
      ? `<ul class="prop-pdf-summary__list">${state.selectedOptions.map((o) => `<li>${esc(o)}</li>`).join('')}</ul>`
      : '<p class="prop-pdf-summary__empty">No optional items selected.</p>';
    const optionsSummary = `<div class="prop-pdf-summary">
  <h3 class="prop-block-heading">Selected Options</h3>
  ${itemsHtml}
</div>`;
    html = replaceDivMatching(html, '<div class="prop-options fade-up"', optionsSummary);
  }

  if (state.paymentPlan) {
    const pp = state.paymentPlan;
    const rows = [
      `<li><strong>Plan:</strong> ${esc(pp.plan_label || pp.plan_id)}</li>`,
      `<li><strong>Base Amount:</strong> ${esc(formatCents(pp.base_cents))}</li>`,
    ];
    if (pp.fee_cents > 0) {
      rows.push(`<li><strong>Plan Fee:</strong> ${esc(formatCents(pp.fee_cents))}</li>`);
    }
    rows.push(`<li><strong>Total Amount:</strong> ${esc(formatCents(pp.total_cents))}</li>`);
    if (pp.months > 0 && pp.per_month_cents > 0) {
      rows.push(`<li><strong>Estimated Monthly (${pp.months} months):</strong> ${esc(formatCents(pp.per_month_cents))}/mo</li>`);
    }
    const planSummary = `<div class="prop-pdf-summary">
  <h3 class="prop-block-heading">Selected Payment Plan</h3>
  <ul class="prop-pdf-summary__list">${rows.join('')}</ul>
</div>`;
    html = replaceDivMatching(html, '<div class="prop-payment-plan fade-up"', planSummary);
  } else if (state.signed) {
    html = replaceDivMatching(html, '<div class="prop-payment-plan fade-up"', '');
  }

  if (state.signed && Array.isArray(state.signatures) && state.signatures.length > 0) {
    const sigCards = state.signatures
      .map((s) => {
        const imgHtml = s.signatureUrl
          ? `<img class="prop-pdf-sig__img" src="${esc(s.signatureUrl)}" alt="Signature of ${esc(s.signed_name || s.name)}">`
          : '';
        const optsLine =
          Array.isArray(s.selectedOptions) && s.selectedOptions.length > 0
            ? `<div><strong>Selected Options:</strong> ${s.selectedOptions.map(esc).join(', ')}</div>`
            : '';
        const planLine = s.paymentPlan
          ? `<div><strong>Payment Plan:</strong> ${esc(s.paymentPlan.plan_label || s.paymentPlan.plan_id)} (${esc(formatCents(s.paymentPlan.total_cents))})</div>`
          : '';
        return `<div class="prop-pdf-sig__card">
      ${imgHtml}
      <div class="prop-pdf-sig__meta">
        <div><strong>Signed by:</strong> ${esc(s.signed_name || s.name)} (${esc(s.email)})</div>
        <div><strong>Signed at (UTC):</strong> ${esc(s.signed_at)}</div>
        <div><strong>Affirmative Consent:</strong> Electronic transaction consent &amp; intent to sign confirmed</div>
        ${optsLine}
        ${planLine}
        ${s.consent_version_id ? `<div><strong>Consent version:</strong> <code>${esc(s.consent_version_id)}</code></div>` : ''}
        ${s.evidence_hmac ? `<div class="prop-pdf-sig__hash"><strong>Evidence HMAC:</strong> <code>${esc(s.evidence_hmac)}</code></div>` : ''}
      </div>
    </div>`;
      })
      .join('\n  ');

    const consentBlock =
      state.consentDisclosureHtml || state.consentElectronicLabel || state.consentIntentLabel
        ? `<div class="prop-pdf-consent">
  <h3 class="prop-block-heading">Recorded Electronic Consent Disclosure</h3>
  ${state.consentElectronicLabel ? `<p><strong>&#10003;</strong> ${esc(state.consentElectronicLabel)}</p>` : ''}
  ${state.consentIntentLabel ? `<p><strong>&#10003;</strong> ${esc(state.consentIntentLabel)}</p>` : ''}
  ${state.consentDisclosureHtml ? `<div class="prop-pdf-consent__body">${state.consentDisclosureHtml}</div>` : ''}
</div>`
        : '';

    const certBlock = `<div class="prop-pdf-signature">
  <h2 class="prop-sig__title">Execution &amp; Audit Record</h2>
  ${sigCards}
  ${state.frozenHtmlSha256 ? `<p class="prop-pdf-sig__hash"><strong>Frozen Document SHA-256:</strong> <code>${esc(state.frozenHtmlSha256)}</code></p>` : ''}
  ${consentBlock}
</div>`;
    html = replaceDivMatching(html, '<div class="prop-signature fade-up"', certBlock);
  } else if (state.forPdf || state.forEmail) {
    const unsignedBlock = `<div class="prop-pdf-signature prop-pdf-signature--unsigned">
  <h2 class="prop-sig__title">Signature</h2>
  <p>Not signed yet.</p>
</div>`;
    html = replaceDivMatching(html, '<div class="prop-signature fade-up"', unsignedBlock);
  }

  return html;
}

module.exports = {
  esc,
  md,
  renderParagraph,
  renderBlocks,
  findDivBlockBounds,
  renderStaticProposalBody,
  defaultSelectedOptionState,
};
