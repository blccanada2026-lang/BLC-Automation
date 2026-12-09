/**
 * portal-view-team-hours-grouped.test.js
 *
 * Runs PortalView.html's renderTeamHoursGrouped_ / buildTeamHoursRow_
 * (extracted from the HTML) against a minimal fake DOM: one section per TL,
 * TL heads their own section, sorted by subtotal desc, "No supervisor" last.
 */
const fs   = require('fs');
const path = require('path');

function el(tag) {
  return { tag, children: [], style: {}, textContent: '', colSpan: 1, listeners: {},
    appendChild(c) { this.children.push(c); return c; },
    addEventListener(t, f) { this.listeners[t] = f; } };
}
function text(node) { return node.textContent + node.children.map(text).join(''); }

beforeAll(() => {
  const html = fs.readFileSync(path.join(__dirname, '../src/07-portal/PortalView.html'), 'utf8');
  const start = html.indexOf('function buildTeamHoursRow_(');
  const end   = html.indexOf('function renderLeaderDashboard(');
  global.document = { createElement: el };
  (0, eval)(html.slice(start, end));
});

function r(code, name, sup, supName, total) {
  return { person_code: code, name, supervisor_code: sup, supervisor_name: supName,
           design_hours: total, qc_hours: 0, total_hours: total };
}

function render(rows) {
  const tbody = el('tbody');
  renderTeamHoursGrouped_(rows, tbody);
  return tbody.children;
}
const headers = (trs) => trs.filter(t => t.listeners.click);

test('groups by TL, TL inside own section, sorted by subtotal, No supervisor last', () => {
  const trs = render([
    r('DBG', 'Deb',   '',    '',      40),   // no supervisor — biggest, still last
    r('D1',  'Des 1', 'BCH', 'Bach',  10),
    r('BCH', 'Bach',  'SGO', 'Sarty',  5),
    r('D2',  'Des 2', 'SDA', 'Sandy', 30),
    r('D3',  'Des 3', 'BCH', 'Bach',  10)
  ]);
  const hs = headers(trs);
  expect(hs.map(h => text(h.children[0]))).toEqual([
    '▶Sandy’s team1 person', '▶Bach’s team3 people', '▶No supervisor1 person']);
  expect(hs.map(h => h.children[1].textContent)).toEqual(['30.0', '25.0', '40.0']);
});

test('detail rows start collapsed and toggle on header click', () => {
  const trs = render([r('D1', 'Des 1', 'BCH', 'Bach', 3), r('D2', 'Des 2', 'BCH', 'Bach', 2)]);
  const details = trs.filter(t => !t.listeners.click);
  expect(details.every(d => d.style.display === 'none')).toBe(true);
  headers(trs)[0].listeners.click();
  expect(details.every(d => d.style.display === '')).toBe(true);
  expect(details.map(d => d.children[0].textContent)).toEqual(['Des 1', 'Des 2']);
});
