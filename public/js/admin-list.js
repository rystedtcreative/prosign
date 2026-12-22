'use strict';

(function () {
  // Client-side dashboard filter
  const statusFilter = document.getElementById('filter-status');
  const searchFilter = document.getElementById('filter-search');
  const rows = Array.from(document.querySelectorAll('tr[data-proposal-row]'));
  const emptyRow = document.getElementById('filter-empty-row');

  function applyFilters() {
    const statusVal = statusFilter ? statusFilter.value : '';
    const q = searchFilter ? searchFilter.value.trim().toLowerCase() : '';
    let visible = 0;

    for (const row of rows) {
      const rowStatus = row.dataset.status || '';
      const haystack = (row.dataset.search || '').toLowerCase();
      const statusOk =
        !statusVal ||
        (statusVal === 'open' ? rowStatus === 'sent' || rowStatus === 'viewed' : rowStatus === statusVal);
      const searchOk = !q || haystack.includes(q);
      const show = statusOk && searchOk;
      row.classList.toggle('hidden', !show);
      if (show) visible++;
    }

    if (emptyRow) {
      emptyRow.classList.toggle('hidden', visible > 0 || rows.length === 0);
    }
  }

  if (statusFilter) {
    const params = new URLSearchParams(window.location.search);
    const initial = params.get('status');
    if (initial && Array.from(statusFilter.options).some((o) => o.value === initial)) {
      statusFilter.value = initial;
    }
    statusFilter.addEventListener('change', () => {
      const next = statusFilter.value;
      const url = new URL(window.location.href);
      if (next) url.searchParams.set('status', next);
      else url.searchParams.delete('status');
      url.searchParams.delete('page');
      window.location.assign(url.toString());
    });
  }
  if (searchFilter) {
    searchFilter.addEventListener('input', applyFilters);
  }
  if (rows.length > 0) {
    applyFilters();
  }

  document.querySelectorAll('[data-print-btn]').forEach((btn) => {
    btn.addEventListener('click', () => window.print());
  });

  // CSP-safe confirmation handler for destructive/state-changing forms
  document.querySelectorAll('form[data-confirm]').forEach((form) => {
    form.addEventListener('submit', (e) => {
      const msg = form.getAttribute('data-confirm');
      if (msg && !window.confirm(msg)) {
        e.preventDefault();
      }
    });
  });
})();
