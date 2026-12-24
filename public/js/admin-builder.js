'use strict';

(function () {
  const initEl = document.getElementById('builder-init');
  if (!initEl) return;

  const state = JSON.parse(initEl.textContent || '{}');
  const csrf = document.body.dataset.csrf || '';

  const titleInput = document.getElementById('proposal-title');
  const blocksContainer = document.getElementById('builder-blocks');
  const markupTextarea = document.getElementById('markup-textarea');
  const previewFrame = document.getElementById('builder-preview-frame');
  const errorBanner = document.getElementById('builder-error');
  const tabVisual = document.getElementById('tab-visual');
  const tabMarkup = document.getElementById('tab-markup');
  const panelVisual = document.getElementById('panel-visual');
  const panelMarkup = document.getElementById('panel-markup');
  const saveBtn = document.getElementById('builder-save-btn');
  const refreshPreviewBtn = document.getElementById('builder-refresh-preview');

  let activeTab = 'visual';
  let previewTimer = null;
  let heroTitleLocked = false;

  function heroTitleFromInternal() {
    return titleInput && titleInput.value.trim() ? titleInput.value.trim() : '';
  }

  function defaultBlocks() {
    return [
      { type: 'hero', title: heroTitleFromInternal(), client: 'Client Name', date: new Date().toISOString().slice(0, 10) },
      { type: 'section', heading: 'Overview' },
      { type: 'text', body: 'Describe the goals, approach, and expected outcomes for this engagement.' },
      { type: 'deliverables', heading: 'Deliverables', items: ['Discovery and scope plan', 'Implementation and review'] },
      { type: 'timeline', heading: 'Timeline', steps: [{ label: 'Phase 1: Discovery', duration: 'Week 1' }, { label: 'Phase 2: Delivery', duration: 'Weeks 2-4' }] },
      {
        type: 'options',
        heading: 'Scope Options',
        items: [
          { name: 'Core Engagement', price: '$4,000', featured: true, tags: [], body: 'Primary scope for this proposal.' },
          { name: 'Optional Add-On', price: '$1,000', featured: false, tags: ['optional'], body: 'Optional extra work the client can include.' },
        ],
      },
      { type: 'paymentplan' },
      { type: 'agreement', heading: 'Terms', body: 'Replace this placeholder paragraph with your firm’s agreement terms.' },
      { type: 'signature', label: 'Authorized Signature' },
    ];
  }

  let blocks = Array.isArray(state.blocks) && state.blocks.length > 0 ? state.blocks : defaultBlocks();
  if (state.mode === 'edit') {
    const existingHero = blocks.find((b) => b.type === 'hero');
    if (existingHero && String(existingHero.title || '') !== String(state.title || '')) {
      heroTitleLocked = true;
    }
  }

  function syncHeroTitleFromInternal() {
    if (heroTitleLocked) return;
    const hero = blocks.find((b) => b.type === 'hero');
    if (!hero) return;
    hero.title = heroTitleFromInternal();
  }

  function showError(msg) {
    if (!errorBanner) return;
    errorBanner.textContent = msg;
    errorBanner.classList.remove('hidden');
  }

  function clearError() {
    if (!errorBanner) return;
    errorBanner.textContent = '';
    errorBanner.classList.add('hidden');
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'checked') node.checked = Boolean(v);
      else if (k === 'value') node.value = v === undefined || v === null ? '' : String(v);
      else node.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else if (child) node.appendChild(child);
    }
    return node;
  }

  function labeledInput(labelText, value, onInput, { placeholder = '', type = 'text' } = {}) {
    const input = el('input', { type, value, placeholder });
    input.addEventListener('input', () => {
      onInput(input.value);
      schedulePreview();
    });
    return el('div', { class: 'field' }, [el('label', { text: labelText }), input]);
  }

  function labeledTextarea(labelText, value, onInput, { rows = 4, placeholder = '' } = {}) {
    const ta = el('textarea', { rows, placeholder });
    ta.value = value || '';
    ta.addEventListener('input', () => {
      onInput(ta.value);
      schedulePreview();
    });
    return el('div', { class: 'field' }, [el('label', { text: labelText }), ta]);
  }

  function renderBlockCard(block, index) {
    const moveUp = el('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: 'Up' });
    moveUp.disabled = index === 0;
    moveUp.addEventListener('click', () => {
      if (index > 0) {
        [blocks[index - 1], blocks[index]] = [blocks[index], blocks[index - 1]];
        renderBlocksUI();
        schedulePreview();
      }
    });

    const moveDown = el('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: 'Down' });
    moveDown.disabled = index === blocks.length - 1;
    moveDown.addEventListener('click', () => {
      if (index < blocks.length - 1) {
        [blocks[index], blocks[index + 1]] = [blocks[index + 1], blocks[index]];
        renderBlocksUI();
        schedulePreview();
      }
    });

    const removeBtn = el('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: 'Remove' });
    removeBtn.addEventListener('click', () => {
      blocks.splice(index, 1);
      renderBlocksUI();
      schedulePreview();
    });

    const head = el('div', { class: 'builder-block__head' }, [
      el('span', { class: 'builder-block__type', text: block.type }),
      el('div', { class: 'row' }, [moveUp, moveDown, removeBtn]),
    ]);

    const body = el('div', { class: 'stack' });

    switch (block.type) {
      case 'hero':
        body.appendChild(
          labeledInput('Hero Title', block.title || '', (v) => {
            block.title = v;
            heroTitleLocked = true;
          })
        );
        body.appendChild(labeledInput('Client Name', block.client || '', (v) => (block.client = v)));
        body.appendChild(labeledInput('Date', block.date || '', (v) => (block.date = v), { placeholder: 'YYYY-MM-DD' }));
        break;

      case 'section':
        body.appendChild(labeledInput('Section Heading', block.heading || '', (v) => (block.heading = v)));
        break;

      case 'text':
        body.appendChild(
          labeledTextarea('Paragraphs (separate with a blank line; **bold** and *italic* supported)', block.body || '', (v) => (block.body = v), { rows: 4 })
        );
        break;

      case 'cta':
        body.appendChild(
          labeledTextarea('Callout / Call to Action Text', block.body || '', (v) => (block.body = v), { rows: 3 })
        );
        break;

      case 'deliverables': {
        body.appendChild(labeledInput('Heading (optional)', block.heading || '', (v) => (block.heading = v)));
        const lines = Array.isArray(block.items) ? block.items.join('\n') : '';
        body.appendChild(
          labeledTextarea('Deliverables (one per line)', lines, (v) => {
            block.items = v.split('\n').map((l) => l.trim()).filter(Boolean);
          }, { rows: 4 })
        );
        break;
      }

      case 'timeline': {
        body.appendChild(labeledInput('Heading (optional)', block.heading || '', (v) => (block.heading = v)));
        if (!Array.isArray(block.steps)) block.steps = [];
        block.steps.forEach((step, sIdx) => {
          const row = el('div', { class: 'builder-subcard stack' });
          row.appendChild(labeledInput(`Step ${sIdx + 1} Label`, step.label || '', (v) => (step.label = v)));
          row.appendChild(labeledInput('Duration', step.duration || '', (v) => (step.duration = v), { placeholder: 'Week 1' }));
          const del = el('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: 'Remove Step' });
          del.addEventListener('click', () => {
            block.steps.splice(sIdx, 1);
            renderBlocksUI();
            schedulePreview();
          });
          row.appendChild(del);
          body.appendChild(row);
        });
        const addStep = el('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: '+ Add Timeline Step' });
        addStep.addEventListener('click', () => {
          block.steps.push({ label: '', duration: '' });
          renderBlocksUI();
        });
        body.appendChild(addStep);
        break;
      }

      case 'options': {
        body.appendChild(labeledInput('Heading (optional)', block.heading || '', (v) => (block.heading = v)));
        if (!Array.isArray(block.items)) block.items = [];
        block.items.forEach((opt, oIdx) => {
          const card = el('div', { class: 'builder-subcard stack' });
          card.appendChild(labeledInput(`Option ${oIdx + 1} Name`, opt.name || '', (v) => (opt.name = v)));
          card.appendChild(labeledInput('Price', opt.price || '', (v) => (opt.price = v), { placeholder: '$2,500' }));
          card.appendChild(
            labeledInput('Tags (comma-separated, e.g. optional, monthly)', Array.isArray(opt.tags) ? opt.tags.join(', ') : '', (v) => {
              opt.tags = v.split(',').map((t) => t.trim()).filter(Boolean);
            })
          );
          const featCheck = el('input', { type: 'checkbox', checked: Boolean(opt.featured) });
          featCheck.addEventListener('change', () => {
            opt.featured = featCheck.checked;
            schedulePreview();
          });
          card.appendChild(el('label', { class: 'field field--inline' }, [featCheck, 'Mark as featured / recommended']));
          card.appendChild(labeledTextarea('Description', opt.body || '', (v) => (opt.body = v), { rows: 2 }));
          const del = el('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: 'Remove Option' });
          del.addEventListener('click', () => {
            block.items.splice(oIdx, 1);
            renderBlocksUI();
            schedulePreview();
          });
          card.appendChild(del);
          body.appendChild(card);
        });
        const addOpt = el('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: '+ Add Option Card' });
        addOpt.addEventListener('click', () => {
          block.items.push({ name: 'New Option', price: '$1,000', featured: false, tags: [], body: '' });
          renderBlocksUI();
          schedulePreview();
        });
        body.appendChild(addOpt);
        break;
      }

      case 'pricing': {
        body.appendChild(labeledInput('Heading (optional)', block.heading || '', (v) => (block.heading = v)));
        if (!Array.isArray(block.rows)) block.rows = [];
        block.rows.forEach((r, rIdx) => {
          const card = el('div', { class: 'builder-subcard stack' });
          card.appendChild(labeledInput(`Line ${rIdx + 1} Label`, r.label || '', (v) => (r.label = v)));
          card.appendChild(labeledInput('Amount', r.amount || '', (v) => (r.amount = v), { placeholder: '$2,000' }));
          const del = el('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: 'Remove Row' });
          del.addEventListener('click', () => {
            block.rows.splice(rIdx, 1);
            renderBlocksUI();
            schedulePreview();
          });
          card.appendChild(del);
          body.appendChild(card);
        });
        const addRow = el('button', { type: 'button', class: 'btn btn--ghost btn--sm', text: '+ Add Pricing Row' });
        addRow.addEventListener('click', () => {
          block.rows.push({ label: '', amount: '' });
          renderBlocksUI();
        });
        body.appendChild(addRow);

        const totalObj = block.total || { label: '', amount: '' };
        body.appendChild(
          labeledInput('Total Label (optional)', totalObj.label || '', (v) => {
            if (!block.total) block.total = { label: '', amount: '' };
            block.total.label = v;
          })
        );
        body.appendChild(
          labeledInput('Total Amount (optional)', totalObj.amount || '', (v) => {
            if (!block.total) block.total = { label: '', amount: '' };
            block.total.amount = v;
          })
        );
        break;
      }

      case 'agreement':
        body.appendChild(labeledInput('Heading (optional)', block.heading || '', (v) => (block.heading = v)));
        body.appendChild(
          labeledTextarea('Agreement Paragraphs (separate with blank lines)', block.body || '', (v) => (block.body = v), { rows: 5 })
        );
        break;

      case 'signature':
        body.appendChild(labeledInput('Signature Label', block.label || 'Authorized Signature', (v) => (block.label = v)));
        break;

      case 'paymentplan':
        body.appendChild(el('p', { class: 'muted', text: 'Renders the payment plans configured in config/plans.json. No extra fields needed.' }));
        break;
    }

    return el('div', { class: 'builder-block' }, [head, body]);
  }

  function renderBlocksUI() {
    blocksContainer.innerHTML = '';
    blocks.forEach((b, idx) => blocksContainer.appendChild(renderBlockCard(b, idx)));
  }

  // Add block buttons
  document.querySelectorAll('[data-add-block]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const type = btn.dataset.addBlock;
      const templates = {
        hero: { type: 'hero', title: '', client: '', date: '' },
        section: { type: 'section', heading: 'New Section' },
        text: { type: 'text', body: '' },
        cta: { type: 'cta', body: '' },
        deliverables: { type: 'deliverables', heading: 'Deliverables', items: [''] },
        timeline: { type: 'timeline', heading: 'Timeline', steps: [{ label: '', duration: '' }] },
        options: { type: 'options', heading: 'Options', items: [{ name: 'Option A', price: '$1,000', featured: false, tags: [], body: '' }] },
        pricing: { type: 'pricing', heading: 'Pricing', rows: [{ label: 'Item', amount: '$1,000' }], total: { label: 'Total', amount: '$1,000' } },
        agreement: { type: 'agreement', heading: 'Agreement', body: '' },
        signature: { type: 'signature', label: 'Authorized Signature' },
        paymentplan: { type: 'paymentplan' },
      };
      if (templates[type]) {
        blocks.push(templates[type]);
        renderBlocksUI();
        schedulePreview();
      }
    });
  });

  async function refreshPreview() {
    clearError();
    const payload =
      activeTab === 'visual'
        ? { mode: 'builder', title: titleInput.value, blocks }
        : { mode: 'markup', title: titleInput.value, markup: markupTextarea.value };

    try {
      const resp = await fetch('/admin/builder/preview', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        showError((data.error && data.error.message) || 'Preview failed.');
        return;
      }
      if (activeTab === 'visual' && typeof data.markup === 'string') {
        markupTextarea.value = data.markup;
      }
      if (previewFrame && typeof data.preview_html === 'string') {
        previewFrame.srcdoc = data.preview_html;
      }
    } catch {
      showError('Network error while rendering live preview.');
    }
  }

  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(refreshPreview, 450);
  }

  if (tabVisual && tabMarkup) {
    tabMarkup.addEventListener('click', async () => {
      if (activeTab === 'markup') return;
      clearError();
      if (blocks.length === 0) {
        markupTextarea.value = '';
        activeTab = 'markup';
        tabVisual.classList.remove('is-active');
        tabMarkup.classList.add('is-active');
        panelVisual.classList.add('hidden');
        panelMarkup.classList.remove('hidden');
        return;
      }
      // Serialize current builder blocks via server so markup tab shows exact canonical syntax
      try {
        const resp = await fetch('/admin/builder/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Accept: 'application/json' },
          body: JSON.stringify({ mode: 'builder', title: titleInput.value, blocks }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          showError((data.error && data.error.message) || 'Could not serialize builder fields.');
          return;
        }
        markupTextarea.value = data.markup || '';
        activeTab = 'markup';
        tabVisual.classList.remove('is-active');
        tabMarkup.classList.add('is-active');
        panelVisual.classList.add('hidden');
        panelMarkup.classList.remove('hidden');
      } catch {
        showError('Network error while switching to markup view.');
      }
    });

    tabVisual.addEventListener('click', async () => {
      if (activeTab === 'visual') return;
      clearError();
      try {
        const resp = await fetch('/admin/builder/parse', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Accept: 'application/json' },
          body: JSON.stringify({ markup: markupTextarea.value }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          showError((data.error && data.error.message) || 'Markup has errors — fix them before switching back to visual builder.');
          return;
        }
        blocks = Array.isArray(data.blocks) && data.blocks.length ? data.blocks : defaultBlocks();
        activeTab = 'visual';
        tabMarkup.classList.remove('is-active');
        tabVisual.classList.add('is-active');
        panelMarkup.classList.add('hidden');
        panelVisual.classList.remove('hidden');
        renderBlocksUI();
        refreshPreview();
      } catch {
        showError('Network error while parsing markup.');
      }
    });
  }

  if (titleInput) {
    titleInput.addEventListener('input', () => {
      if (activeTab === 'visual') {
        syncHeroTitleFromInternal();
        renderBlocksUI();
      }
      schedulePreview();
    });
  }
  if (markupTextarea) {
    markupTextarea.addEventListener('input', schedulePreview);
  }
  if (refreshPreviewBtn) {
    refreshPreviewBtn.addEventListener('click', refreshPreview);
  }

  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      clearError();
      const title = titleInput ? titleInput.value.trim() : '';
      if (!title) {
        showError('Proposal title is required.');
        return;
      }

      saveBtn.disabled = true;
      const orig = saveBtn.textContent;
      saveBtn.textContent = 'Saving…';

      const payload =
        activeTab === 'visual'
          ? { mode: 'builder', title, blocks }
          : { mode: 'markup', title, markup: markupTextarea.value };

      try {
        const resp = await fetch(state.actionUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrf,
            'X-Requested-With': 'XMLHttpRequest',
            Accept: 'application/json',
          },
          body: JSON.stringify(payload),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          showError((data.error && data.error.message) || 'Could not save proposal.');
          saveBtn.disabled = false;
          saveBtn.textContent = orig;
          return;
        }
        window.location.href = data.redirect || '/admin';
      } catch {
        showError('Network error while saving proposal.');
        saveBtn.disabled = false;
        saveBtn.textContent = orig;
      }
    });
  }

  renderBlocksUI();
  refreshPreview();
})();
