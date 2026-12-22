'use strict';

(function () {
  const body = document.body;
  const signToken = body.dataset.signToken || '';
  const isSignedView = body.dataset.signedView === 'true';
  const isReviewView = body.dataset.reviewView === 'true';
  const isReadOnly = isSignedView || isReviewView;
  const pdfEndpoint = body.dataset.pdfEndpoint || '';
  const defaultBaseCents = Number.parseInt(body.dataset.baseAmountCents || '0', 10) || 0;

  // 1. Scroll reveal for .fade-up blocks
  const fadeEls = Array.from(document.querySelectorAll('.fade-up'));
  function revealVisible() {
    const vh = window.innerHeight || 800;
    for (const el of fadeEls) {
      if (el.classList.contains('is-visible')) continue;
      const r = el.getBoundingClientRect();
      if (r.top < vh - 20 && r.bottom > 0) {
        el.classList.add('is-visible');
      }
    }
  }
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            io.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.05 }
    );
    fadeEls.forEach((el) => io.observe(el));
  }
  window.addEventListener('scroll', revealVisible, { passive: true });
  revealVisible();

  // 2. Scroll hint hides when signature block is visible
  const scrollHint = document.querySelector('[data-scroll-hint]');
  const sigBlock = document.querySelector('[data-signature-block="true"]');
  if (scrollHint && sigBlock && !isReadOnly && 'IntersectionObserver' in window) {
    const sigObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          scrollHint.classList.add('is-hidden');
        }
      },
      { threshold: 0.1 }
    );
    sigObserver.observe(sigBlock);
  } else if (scrollHint && (!sigBlock || isReadOnly)) {
    scrollHint.classList.add('is-hidden');
  }

  function formatCents(cents) {
    const dollars = Number(cents || 0) / 100;
    return (
      '$' +
      dollars.toLocaleString('en-US', {
        minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
        maximumFractionDigits: 2,
      })
    );
  }

  // 3. Option card multi-select
  const optionContainers = Array.from(document.querySelectorAll('.prop-options'));
  const optionCards = Array.from(document.querySelectorAll('.prop-option-card'));
  const proposalId = optionContainers[0] ? optionContainers[0].dataset.proposalId || 'draft' : 'draft';
  const storageKey = `prosign_selection_${proposalId}`;

  function getSelectedOptionNames() {
    return optionCards
      .filter((c) => c.classList.contains('is-selected'))
      .map((c) => c.dataset.option)
      .filter(Boolean);
  }

  function computeSelectedBaseCents() {
    if (optionCards.length === 0) return defaultBaseCents;
    let sum = 0;
    for (const card of optionCards) {
      if (!card.classList.contains('is-selected')) continue;
      if (card.dataset.recurring === 'true') continue;
      const cents = Number.parseInt(card.dataset.cents || '', 10);
      if (Number.isFinite(cents)) sum += cents;
    }
    return sum;
  }

  function updateOptionTotals() {
    const sum = computeSelectedBaseCents();
    const recurring = optionCards
      .filter((c) => c.classList.contains('is-selected') && c.dataset.recurring === 'true')
      .map((c) => `${c.dataset.option} (${c.dataset.price})`);

    document.querySelectorAll('[data-options-total]').forEach((el) => {
      let label = formatCents(sum);
      if (recurring.length > 0) {
        label += ` + ${recurring.join(', ')}`;
      }
      el.textContent = label;
    });

    document.dispatchEvent(new CustomEvent('prosign:options-changed', { detail: { baseCents: sum } }));
  }

  if (optionCards.length > 0 && !isReadOnly) {
    // Restore saved selection if present
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        const names = new Set(JSON.parse(saved));
        optionCards.forEach((card) => {
          const on = names.has(card.dataset.option);
          card.classList.toggle('is-selected', on);
          card.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      }
    } catch {
      // Ignore storage errors
    }

    const toggleCard = (card) => {
      const next = !card.classList.contains('is-selected');
      card.classList.toggle('is-selected', next);
      card.setAttribute('aria-pressed', next ? 'true' : 'false');
      try {
        localStorage.setItem(storageKey, JSON.stringify(getSelectedOptionNames()));
      } catch {
        // Ignore storage errors
      }
      updateOptionTotals();
    };

    optionCards.forEach((card) => {
      card.addEventListener('click', () => toggleCard(card));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleCard(card);
        }
      });
    });

    updateOptionTotals();
  }

  // 4. Payment plan picker (preview math only; server recomputes on submit)
  const planCards = Array.from(document.querySelectorAll('.prop-plan-card'));
  const planSummaryEl = document.querySelector('[data-plan-summary]');

  function getSelectedPlanCard() {
    return planCards.find((c) => c.classList.contains('is-selected')) || planCards[0] || null;
  }

  function getSelectedPlanId() {
    const card = getSelectedPlanCard();
    return card ? card.dataset.planId || '' : '';
  }

  function updatePlanSummary() {
    const card = getSelectedPlanCard();
    if (!card || !planSummaryEl) return;
    const baseCents = computeSelectedBaseCents();
    const feeRate = Number.parseFloat(card.dataset.planFee || '0') || 0;
    const months = Number.parseInt(card.dataset.planMonths || '0', 10) || 0;
    const feeCents = Math.round(baseCents * feeRate);
    const totalCents = baseCents + feeCents;
    const perMonthCents = months > 0 ? Math.round(totalCents / months) : 0;

    let text = `${card.dataset.planLabel}: Total ${formatCents(totalCents)}`;
    if (feeCents > 0) {
      text += ` (includes ${formatCents(feeCents)} plan fee)`;
    }
    if (months > 0 && perMonthCents > 0) {
      text += ` — ${months} monthly payments of ${formatCents(perMonthCents)}`;
    }
    planSummaryEl.textContent = text;
  }

  if (planCards.length > 0 && !isReadOnly) {
    const selectPlan = (card) => {
      planCards.forEach((c) => {
        const active = c === card;
        c.classList.toggle('is-selected', active);
        c.setAttribute('aria-checked', active ? 'true' : 'false');
      });
      updatePlanSummary();
    };

    planCards.forEach((card) => {
      card.addEventListener('click', () => selectPlan(card));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectPlan(card);
        }
      });
    });

    document.addEventListener('prosign:options-changed', updatePlanSummary);
    updatePlanSummary();
  }

  // 5. Signature canvas, consents, and submission
  const canvas = document.getElementById('sig-canvas');
  const sigNameInput = document.getElementById('sig-name');
  const sigDateInput = document.getElementById('sig-date');
  const consentElectronic = document.getElementById('consent-electronic');
  const consentIntent = document.getElementById('consent-intent');
  const clearBtn = document.querySelector('[data-sig-clear]');
  const submitBtn = document.querySelector('[data-sig-submit]');
  const errorBox = document.querySelector('[data-sig-error]');
  const sigPanel = document.querySelector('[data-sig-panel]');

  if (sigDateInput) {
    sigDateInput.value = new Date().toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  }

  if (canvas && !isReadOnly) {
    const ctx = canvas.getContext('2d');
    ctx.strokeStyle = '#000000';
    ctx.fillStyle = '#000000';
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    let drawing = false;
    let lastPt = null;

    function getPoint(e) {
      const rect = canvas.getBoundingClientRect();
      const src = e.touches && e.touches.length ? e.touches[0] : e;
      return {
        x: (src.clientX - rect.left) * (canvas.width / rect.width),
        y: (src.clientY - rect.top) * (canvas.height / rect.height),
      };
    }

    function startDraw(e) {
      if (e.cancelable) e.preventDefault();
      drawing = true;
      const pt = getPoint(e);
      lastPt = pt;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    }

    function moveDraw(e) {
      if (!drawing) return;
      if (e.cancelable) e.preventDefault();
      const pt = getPoint(e);
      ctx.beginPath();
      ctx.moveTo(lastPt.x, lastPt.y);
      ctx.lineTo(pt.x, pt.y);
      ctx.stroke();
      lastPt = pt;
    }

    function endDraw() {
      drawing = false;
      lastPt = null;
    }

    canvas.addEventListener('mousedown', startDraw);
    canvas.addEventListener('mousemove', moveDraw);
    canvas.addEventListener('mouseup', endDraw);
    canvas.addEventListener('mouseleave', endDraw);
    canvas.addEventListener('touchstart', startDraw, { passive: false });
    canvas.addEventListener('touchmove', moveDraw, { passive: false });
    canvas.addEventListener('touchend', endDraw);
    canvas.addEventListener('touchcancel', endDraw);

    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      });
    }

    function canvasIsBlank() {
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] > 0) return false;
      }
      return true;
    }

    function exportWhiteBgPng() {
      const off = document.createElement('canvas');
      off.width = canvas.width;
      off.height = canvas.height;
      const octx = off.getContext('2d');
      octx.fillStyle = '#ffffff';
      octx.fillRect(0, 0, off.width, off.height);
      octx.drawImage(canvas, 0, 0);
      return off.toDataURL('image/png');
    }

    function updateSubmitEnabled() {
      if (!submitBtn) return;
      const ready = Boolean(consentElectronic && consentElectronic.checked && consentIntent && consentIntent.checked);
      submitBtn.disabled = !ready;
    }

    if (consentElectronic) consentElectronic.addEventListener('change', updateSubmitEnabled);
    if (consentIntent) consentIntent.addEventListener('change', updateSubmitEnabled);
    updateSubmitEnabled();

    function showError(msg) {
      if (!errorBox) return;
      errorBox.textContent = msg;
      errorBox.hidden = false;
    }

    function clearError() {
      if (!errorBox) return;
      errorBox.textContent = '';
      errorBox.hidden = true;
    }

    if (submitBtn) {
      submitBtn.addEventListener('click', async () => {
        clearError();
        if (!signToken) {
          showError('Preview mode: open a personal signing link to submit a signature.');
          return;
        }
        const typedName = sigNameInput ? sigNameInput.value.trim() : '';
        if (!typedName) {
          showError('Please type your full name before signing.');
          return;
        }
        if (canvasIsBlank()) {
          showError('Please draw your signature in the signature box.');
          return;
        }
        if (!consentElectronic.checked || !consentIntent.checked) {
          showError('Both consent boxes must be checked to sign.');
          return;
        }

        submitBtn.disabled = true;
        const originalText = submitBtn.textContent;
        submitBtn.textContent = 'Submitting…';

        try {
          const resp = await fetch(`/sign/${encodeURIComponent(signToken)}/submit`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({
              signer_name: typedName,
              signature_png: exportWhiteBgPng(),
              selected_options: getSelectedOptionNames(),
              payment_plan_id: getSelectedPlanId() || undefined,
              consent_electronic: consentElectronic.checked,
              consent_intent: consentIntent.checked,
            }),
          });

          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok) {
            showError((data.error && data.error.message) || data.error || 'Could not record signature. Please check your entries.');
            submitBtn.disabled = false;
            submitBtn.textContent = originalText;
            return;
          }

          try {
            localStorage.removeItem(storageKey);
          } catch {
            // Ignore
          }

          if (sigPanel) {
            sigPanel.innerHTML = '';
            const box = document.createElement('div');
            box.className = 'prop-sig__success';
            const h = document.createElement('h3');
            h.textContent = 'Proposal Signed';
            const p = document.createElement('p');
            p.textContent = 'Your signature has been recorded and a confirmation copy has been sent to your email.';
            box.appendChild(h);
            box.appendChild(p);
            if (data.view_url) {
              const link = document.createElement('a');
              link.href = data.view_url;
              link.className = 'btn btn--primary btn--sm';
              link.textContent = 'View Signed Copy';
              box.appendChild(link);
            }
            sigPanel.appendChild(box);
          }
        } catch {
          showError('Network error while submitting signature. Please try again.');
          submitBtn.disabled = false;
          submitBtn.textContent = originalText;
        }
      });
    }
  }

  // 6. Print & PDF Download with print fallback
  function triggerPrintFallback() {
    document.documentElement.setAttribute('data-pdf', 'true');
    fadeEls.forEach((el) => el.classList.add('is-visible'));
    const cleanup = () => {
      document.documentElement.removeAttribute('data-pdf');
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);
    window.print();
  }

  document.querySelectorAll('[data-print-btn]').forEach((btn) => {
    btn.addEventListener('click', triggerPrintFallback);
  });

  document.querySelectorAll('[data-pdf-download]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const endpoint = btn.dataset.pdfUrl || pdfEndpoint;
      if (!endpoint) {
        triggerPrintFallback();
        return;
      }

      btn.setAttribute('aria-busy', 'true');
      btn.disabled = true;
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/pdf',
      };
      if (body.dataset.csrf) {
        headers['X-CSRF-Token'] = body.dataset.csrf;
      }
      try {
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            selected_options: getSelectedOptionNames(),
            payment_plan_id: getSelectedPlanId() || undefined,
          }),
        });
        if (!resp.ok) {
          triggerPrintFallback();
          return;
        }
        const blob = await resp.blob();
        const cd = resp.headers.get('content-disposition') || '';
        let filename = 'proposal.pdf';
        const utf8Match = cd.match(/filename\*=UTF-8''([^;]+)/i);
        const plainMatch = cd.match(/filename="([^"]+)"/i);
        if (utf8Match) filename = decodeURIComponent(utf8Match[1]);
        else if (plainMatch) filename = plainMatch[1];

        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      } catch {
        triggerPrintFallback();
      } finally {
        btn.removeAttribute('aria-busy');
        btn.disabled = false;
      }
    });
  });
})();
