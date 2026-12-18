'use strict';

// A local reading aid over DisplayBoard's existing table. Keep its cells, copy
// source and observation intact. A highlight expresses no score or preference.
(function expose(root) {
  function enhance(card) {
    const block = card?._displayBlock;
    if (block?.kind !== 'table' || block.partial || block.from === 'companion') return false;
    const wrapper = card.querySelector('.display-block-table');
    const table = wrapper?.querySelector('table');
    if (!table) return false;
    if (wrapper.classList.contains('nestor-comparison')) return true;

    // Only the plain rectangular tables produced by tableBody are eligible.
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
    return true;
  }

  const api = Object.freeze({ enhance });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NestorComparison = api;
})(typeof window === 'undefined' ? globalThis : window);
