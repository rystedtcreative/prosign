'use strict';

const fs = require('node:fs');

function validatePlans(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('config/plans.json must be a non-empty JSON array.');
  }
  const seen = new Set();
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`plans.json entry #${idx} must be an object.`);
    }
    const id = String(item.id || '').trim();
    if (!id || !/^[a-z0-9_-]{1,40}$/i.test(id)) {
      throw new Error(`plans.json entry #${idx} has invalid id "${id}".`);
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate plan id "${id}" in plans.json.`);
    }
    seen.add(id);

    const label = String(item.label || '').trim();
    if (!label) {
      throw new Error(`plans.json entry "${id}" requires a non-empty label.`);
    }

    const fee = Number(item.fee);
    if (!Number.isFinite(fee) || fee < 0 || fee > 1) {
      throw new Error(`plans.json entry "${id}" fee must be a number between 0 and 1 (e.g., 0.05 for 5%).`);
    }

    const months = Number(item.months);
    if (!Number.isInteger(months) || months < 0 || months > 120) {
      throw new Error(`plans.json entry "${id}" months must be an integer between 0 and 120.`);
    }

    return Object.freeze({
      id,
      label,
      fee,
      months,
      description: String(item.description || '').trim(),
    });
  });
}

function loadPlans(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return Object.freeze(validatePlans(raw));
}

function formatCents(cents) {
  if (cents === null || cents === undefined || !Number.isFinite(Number(cents))) return '$0.00';
  const dollars = Number(cents) / 100;
  return '$' + dollars.toLocaleString('en-US', {
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

/**
 * Recomputes all payment plan figures strictly on the server from baseCents + config/plans.json.
 * Ignores any client-submitted monetary amounts.
 */
function calculatePlan({ baseCents, planId, plans }) {
  if (!Array.isArray(plans) || plans.length === 0) {
    throw new Error('No payment plans configured.');
  }
  const chosen = planId ? plans.find((p) => p.id === planId) : plans[0];
  if (!chosen) {
    const err = new Error(`Unknown payment plan "${planId}".`);
    err.code = 'invalid_plan';
    throw err;
  }

  const safeBase = Number.isFinite(Number(baseCents)) && Number(baseCents) >= 0
    ? Math.round(Number(baseCents))
    : 0;
  const feeCents = Math.round(safeBase * chosen.fee);
  const totalCents = safeBase + feeCents;
  const perMonthCents = chosen.months > 0 ? Math.round(totalCents / chosen.months) : 0;

  return {
    plan_id: chosen.id,
    plan_label: chosen.label,
    base_cents: safeBase,
    fee_rate: chosen.fee,
    fee_cents: feeCents,
    total_cents: totalCents,
    months: chosen.months,
    per_month_cents: perMonthCents,
  };
}

module.exports = {
  loadPlans,
  validatePlans,
  calculatePlan,
  formatCents,
};
