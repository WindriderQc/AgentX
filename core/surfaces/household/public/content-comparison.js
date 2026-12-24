'use strict';

// A local reading aid over DisplayBoard's existing table. Keep its cells, copy
// source and observation intact. A highlight expresses no score or preference.
(function expose(root) {
  // DisplayBoard leaves pipe rows without a leading border as plain text.
  // Keep the original pre until all checks have passed. Allow an extra line
  // for Markdown alignment, and read one past each limit to detect overflow.
  function plainTable(doc, body) {
    const lines = body.trim().split(/\r?\n/, 53).map(line => line.trim());
    if (lines.length < 2 || lines.length > 52 || body.includes('\\|') || body.includes('`')) return null;
    const trailing = lines[0].endsWith('|');
    if (lines.some(line => line.startsWith('|') || line.endsWith('|') !== trailing)) return null;
    const matrix = lines.map(line => line.replace(/\|$/, '').split('|', 9).map(value => value.trim()));
    const width = matrix[0].length;
    if (width < 2 || width > 8 || matrix.some(row => row.length !== width || row.includes(''))) return null;
    if (matrix[1].every(value => /^:?-{3,}:?$/.test(value))) matrix.splice(1, 1);
    if (matrix.some(row => row.every(value => /^[:-]+$/.test(value)))) return null;

    const wrapper = doc.createElement('div');
    wrapper.className = 'display-block-table';
    wrapper.tabIndex = 0;
    wrapper.setAttribute('role', 'region');
    wrapper.setAttribute('aria-label', 'Tableau');
    const table = doc.createElement('table');
    matrix.forEach((values, index) => {
      const row = doc.createElement('tr');
      for (const value of values) {
        const cell = doc.createElement(index ? 'td' : 'th');
        cell.textContent = value;
        row.append(cell);
      }
      table.append(row);
    });
    wrapper.append(table);
    return wrapper;
  }

  function enhance(card) {
    const block = card?._displayBlock;
    if (block?.kind !== 'table' || block.partial || block.from === 'companion') return false;
    const native = card.querySelector('.display-block-table');
    const pre = !native && card.querySelector('pre.display-block-text');
    const wrapper = native || (pre && typeof block.body === 'string' && pre.textContent === block.body
      ? plainTable(card.ownerDocument, block.body) : null);
    const table = wrapper?.querySelector('table');
    if (!table) return false;
    if (wrapper.classList.contains('nestor-comparison')) return true;

    // Both paths must yield the same plain rectangular structure.
    if (table.rows.length < 2 || table.rows.length > 51) return false;
    const rows = Array.from(table.rows);
    const headers = Array.from(rows[0].cells);
    if (headers.length < 2 || headers.length > 8) return false;
    const names = headers.map(cell => cell.textContent.trim().normalize().toLowerCase());
    if (names.some(name => !name || name.length > 120) || new Set(names).size !== headers.length) return false;
    if (rows.some((row, index) => row.cells.length !== headers.length || Array.from(row.cells).some(cell =>
      cell.tagName !== (index === 0 ? 'TH' : 'TD') || cell.rowSpan !== 1 || cell.colSpan !== 1
      || cell.querySelector(':not(strong)')))) return false;

    // In a two-column table the headings can both be alternatives. Otherwise
    // keep the leading column as the reference when scrolling horizontally.
    const reference = headers.length > 2;
    let active = null;
    const controls = new Map();
    function mark(column, on) {
      controls.get(column).setAttribute('aria-pressed', String(on));
      for (const row of rows) {
        if (on) row.cells[column].dataset.highlighted = 'true';
        else delete row.cells[column].dataset.highlighted;
      }
    }
    headers.forEach((cell, column) => {
      cell.scope = 'col';
      if (reference && !column) return;
      const button = card.ownerDocument.createElement('button');
      button.type = 'button';
      button.className = 'comparison-toggle';
      button.title = 'Mettre cette colonne en évidence';
      button.setAttribute('aria-pressed', 'false');
      const label = card.ownerDocument.createElement('span');
      label.append(...cell.childNodes);
      button.append(label);
      // Keep the entire focused button in view, including behind a sticky
      // reference. Work in the table's own units so text zoom still works.
      button.addEventListener('focus', () => {
        const available = wrapper.clientWidth;
        if (table.offsetWidth <= available) return;
        const width = table.offsetWidth / headers.length;
        const reserve = reference && available >= 2 * width ? width : 0;
        const left = column * width;
        if (left - reserve < wrapper.scrollLeft) wrapper.scrollLeft = Math.floor(left - reserve);
        else if (left + width > wrapper.scrollLeft + available) wrapper.scrollLeft = Math.ceil(left + width - available);
      });
      button.addEventListener('click', () => {
        if (active !== null) mark(active, false);
        active = active === column ? null : column;
        if (active !== null) mark(active, true);
      });
      controls.set(column, button);
      cell.append(button);
    });
    if (reference) {
      wrapper.classList.add('has-reference');
      for (const row of rows.slice(1)) row.cells[0].setAttribute('role', 'rowheader');
    }
    // Let a tall heading scroll away instead of hiding the values at high zoom.
    if (names.every(name => name.length <= 28)) wrapper.classList.add('compact-headings');
    table.style.setProperty('--comparison-columns', String(headers.length));
    wrapper.classList.add('nestor-comparison');
    if (pre) pre.replaceWith(wrapper);
    return true;
  }

  const api = Object.freeze({ enhance });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NestorComparison = api;
})(typeof window === 'undefined' ? globalThis : window);
