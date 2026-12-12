// Billable — progressive enhancement only. Every page works without JS;
// totals here are a live preview, the server is the source of truth.
(function () {
  'use strict';

  // Copy-to-clipboard buttons: <button data-copy="#input-id">
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-copy]');
    if (!btn) return;
    var input = document.querySelector(btn.getAttribute('data-copy'));
    if (!input) return;
    var done = function () {
      var label = btn.textContent;
      btn.textContent = 'Copied ✓';
      setTimeout(function () {
        btn.textContent = label;
      }, 1500);
    };
    if (navigator.clipboard)
      navigator.clipboard.writeText(input.value).then(done, function () {
        input.select();
      });
    else {
      input.select();
      document.execCommand('copy');
      done();
    }
  });

  // Print / "Download PDF"
  document.addEventListener('click', function (e) {
    if (e.target.closest('[data-print]')) window.print();
  });

  // Confirm destructive forms: <form data-confirm="...">
  document.addEventListener('submit', function (e) {
    var msg = e.target.getAttribute && e.target.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) e.preventDefault();
  });

  // Clickable table rows
  document.addEventListener('click', function (e) {
    var row = e.target.closest('tr[data-href]');
    if (row && !e.target.closest('a, button')) window.location = row.getAttribute('data-href');
  });

  // ---------------- Money (live preview) ----------------
  // Mirrors src/lib/money.js exactly; test/money.test.js runs this file and compares
  // previewTotals against the server's computeTotals.
  function decimals(cur) {
    try {
      return new Intl.NumberFormat('en', { style: 'currency', currency: cur }).resolvedOptions().maximumFractionDigits;
    } catch (_) {
      return 2;
    }
  }
  function fmt(minor, cur) {
    var locale = cur === 'INR' ? 'en-IN' : 'en-US';
    return new Intl.NumberFormat(locale, { style: 'currency', currency: cur }).format(minor / Math.pow(10, decimals(cur)));
  }
  function num(v) {
    var n = parseFloat(v);
    return isFinite(n) ? n : 0;
  }
  function shift(n, digits) {
    return Number((n * Math.pow(10, digits)).toPrecision(15));
  }
  function toMinor(v, cur) {
    return Math.round(shift(num(v), decimals(cur)));
  }
  function lineAmount(qty, unitMinor) {
    return Math.round((Math.round(shift(qty, 3)) * unitMinor) / 1000);
  }

  /** rows: [{quantity, unit_price}] as typed (major units); returns minor units. */
  function previewTotals(rows, discountInput, taxRateInput, cur) {
    // A blank quantity counts as 1, like the server (formToInput in src/web/routes.js).
    var amounts = rows.map(function (r) {
      return lineAmount(String(r.quantity).trim() === '' ? 1 : num(r.quantity), toMinor(r.unit_price, cur));
    });
    var subtotal = amounts.reduce(function (s, a) {
      return s + a;
    }, 0);
    var discount = Math.min(Math.max(0, toMinor(discountInput, cur)), subtotal);
    var taxable = subtotal - discount;
    var tax = Math.round((taxable * Math.round(shift(num(taxRateInput), 3))) / 100000);
    return { amounts: amounts, subtotal: subtotal, discount: discount, tax: tax, total: taxable + tax };
  }
  window.BillablePreview = { previewTotals: previewTotals };

  // ---------------- Invoice editor ----------------
  var form = document.getElementById('invoice-form');
  if (!form) return;

  var itemsEl = document.getElementById('items');
  var template = document.getElementById('item-template');
  var currencyEl = document.getElementById('currency');
  var taxEl = document.getElementById('tax_rate');
  var discountEl = document.getElementById('discount');
  var taxLabelInput = form.querySelector('[name="tax_label"]');

  function recalc() {
    var cur = currencyEl.value;
    var rowEls = Array.prototype.slice.call(itemsEl.querySelectorAll('.item-row'));
    var t = previewTotals(
      rowEls.map(function (row) {
        return { quantity: field(row, 'quantity').value, unit_price: field(row, 'unit_price').value };
      }),
      discountEl.value,
      taxEl.value,
      cur,
    );
    rowEls.forEach(function (row, i) {
      row.querySelector('.amount').textContent = fmt(t.amounts[i], cur);
    });
    document.getElementById('t-subtotal').textContent = fmt(t.subtotal, cur);
    document.getElementById('t-discount').textContent = t.discount ? '−' + fmt(t.discount, cur) : fmt(0, cur);
    document.getElementById('t-tax').textContent = fmt(t.tax, cur);
    document.getElementById('t-tax-label').textContent =
      (taxLabelInput.value || 'Tax') + (num(taxEl.value) ? ' (' + num(taxEl.value) + '%)' : '');
    document.getElementById('t-total').textContent = fmt(t.total, cur);
  }

  function field(row, name) {
    return row.querySelector('[data-field="' + name + '"]');
  }

  // Keep names as items[0][field], items[1][field]... after adds/removes.
  function reindex() {
    itemsEl.querySelectorAll('.item-row').forEach(function (row, i) {
      row.querySelectorAll('[data-field]').forEach(function (input) {
        input.name = 'items[' + i + '][' + input.getAttribute('data-field') + ']';
      });
    });
  }

  document.getElementById('add-item').addEventListener('click', function () {
    var row = template.content.firstElementChild.cloneNode(true);
    itemsEl.appendChild(row);
    reindex();
    recalc();
    row.querySelector('input').focus();
  });

  itemsEl.addEventListener('click', function (e) {
    if (!e.target.closest('.remove-item')) return;
    var rows = itemsEl.querySelectorAll('.item-row');
    var row = e.target.closest('.item-row');
    if (rows.length === 1) {
      row.querySelectorAll('[data-field]').forEach(function (i) {
        i.value = i.getAttribute('data-field') === 'quantity' ? '1' : '';
      });
      field(row, 'description').focus();
    } else {
      // Keep keyboard focus in the list instead of dropping it to <body>.
      var next = row.nextElementSibling || row.previousElementSibling;
      row.remove();
      if (next) field(next, 'description').focus();
    }
    reindex();
    recalc();
  });

  form.addEventListener('input', recalc);
  form.addEventListener('change', recalc);
  reindex();
  recalc();
})();
