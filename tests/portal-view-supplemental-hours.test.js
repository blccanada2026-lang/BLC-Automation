/**
 * portal-view-supplemental-hours.test.js — Priority 2 steps 6–7 (2026-12-10)
 * Runs the "Submit Supplemental Hours" + CEO/HR approvals client JS extracted
 * from PortalView.html against a minimal fake DOM, capturing TOKEN_RUN calls.
 * (Harness copied from portal-view-timesheet-confirmation.test.js.)
 */
const fs   = require('fs');
const path = require('path');

function el(tag) {
  return { tag, children: [], style: {}, textContent: '', className: '', value: '', disabled: false, listeners: {},
    appendChild(c) { this.children.push(c); return c; },
    removeChild(c) { this.children.splice(this.children.indexOf(c), 1); },
    get firstChild() { return this.children[0]; },
    addEventListener(t, f) { this.listeners[t] = f; }, focus() {}, scrollIntoView() {} };
}
const text = (n) => n.textContent + n.children.map(text).join('');
const all  = (n, pred) => (pred(n) ? [n] : []).concat(...n.children.map(c => all(c, pred)));
const buttons = (n) => all(n, x => x.tag === 'button');

let ids, calls, toasts, src;
beforeAll(() => {
  const html = fs.readFileSync(path.join(__dirname, '../src/07-portal/PortalView.html'), 'utf8');
  src = html.slice(html.indexOf('var _tsc = {'), html.indexOf('function exitPreview() {'));
});
beforeEach(() => {
  ids = {}; calls = []; toasts = [];
  ['tsc-section', 'tsc-body', 'tsc-who', 'tsc-total', 'tsc-period', 'tsc-behalf-wrap', 'tsc-person', 'tsc-load-person',
   'tsc-load-self', 'tst-section', 'tst-body', 'tst-period', 'tst-period-label', 'tst-summary', 'tst-refresh', 'tst-remind-all',
   'sup-section', 'sup-body', 'sup-errors', 'sup-mine', 'sup-add-row', 'sup-submit', 'sup-refresh',
   'supa-section', 'supa-body', 'supa-period', 'supa-summary', 'supa-refresh', 'supa-approve-selected']
    .forEach(id => { ids[id] = el('div'); });
  global.document = { createElement: el, getElementById: (id) => ids[id], createTextNode: (t) => Object.assign(el('#text'), { textContent: t }) };
  global.clearEl_ = (e) => { e.children = []; };
  global.makeEmptyDiv_ = (m) => Object.assign(el('div'), { textContent: m });
  global.showToast = (m, t) => toasts.push([t, m]);
  const runner = () => { const r = { s: null, f: null };
    return new Proxy({}, { get: (t, p) => {
      if (p === 'withSuccessHandler') return (h) => { r.s = h; return t.self; };
      if (p === 'withFailureHandler') return (h) => { r.f = h; return t.self; };
      return (...args) => { calls.push({ fn: p, args, ok: r.s, fail: r.f }); };
    }}); };
  global.TOKEN_RUN = new Proxy({}, { get: (t, p) => { const x = runner(); x.self = x; return x[p]; } });
  (0, eval)(src);
  wireSupplemental_();
});


const inputs = (n, type) => all(n, x => x.tag === 'input' && (!type || x.type === type));
const selects = (n) => all(n, x => x.tag === 'select');

const FORM = { people: [{ person_code: 'DS1', name: 'Test Designer' }, { person_code: 'QC1', name: 'Test QC' }],
  categories: ['TRAINING', 'ADMIN', 'MEETINGS', 'SPECIAL', 'MISC'], clients: [{ client_code: 'TEST-CLIENT', client_name: 'Test Client' }],
  max_entries: 50, max_hours: 24, today: '2026-12-10',
  my_submissions: [{ event_id: 'E9', work_date: '2026-12-02', person_code: 'DS1', category: 'ADMIN', hours: 1, client_code: '',
                     billable: false, status: 'REJECTED', notes: 'filing', approval_notes: 'duplicate' }] };

function loadForm() {
  loadSupForm_();
  calls.pop().ok(JSON.stringify(FORM));
}

describe('Submit Supplemental Hours (TL/PM)', () => {
  test('renders one row, the team dropdown and my submissions with the reject reason', () => {
    loadForm();
    const sels = selects(ids['sup-body']);
    expect(sels[0].children.map(o => o.value)).toEqual(['', 'DS1', 'QC1']);
    expect(sels[1].children.map(o => o.value)).toEqual(['TRAINING', 'ADMIN', 'MEETINGS', 'SPECIAL', 'MISC']);
    expect(text(ids['sup-mine'])).toContain('filing — rejected: duplicate');
  });

  test('billable is disabled until a client is chosen, and cleared when the client is removed', () => {
    loadForm();
    const bill = inputs(ids['sup-body'], 'checkbox')[0], client = selects(ids['sup-body'])[2];
    expect(bill.disabled).toBe(true);
    client.value = 'TEST-CLIENT'; client.listeners.change.call(client);
    expect(bill.disabled).toBe(false);
    bill.checked = true; bill.listeners.change.call(bill);
    client.value = ''; client.listeners.change.call(client);
    expect(bill.disabled).toBe(true);
    expect(bill.checked).toBe(false);
  });

  test('missing fields are flagged locally — nothing sent', () => {
    loadForm();
    ids['sup-submit'].listeners.click();
    expect(calls).toHaveLength(0);
    expect(text(ids['sup-errors'])).toContain('Row 1: choose a staff member');
    expect(text(ids['sup-errors'])).toContain('Row 1: say what the hours were for');
  });

  test('two rows submit as one batch; server errors are shown; success resets the form', () => {
    loadForm();
    const fill = (row, who, hrs, notes) => {
      const s = selects(ids['sup-body']).slice(row * 3, row * 3 + 3), i = inputs(ids['sup-body']).filter(x => x.type !== 'checkbox').slice(row * 3, row * 3 + 3);
      s[0].value = who; s[0].listeners.change.call(s[0]);
      i[0].value = hrs; i[0].listeners.input.call(i[0]);
      i[2].value = notes; i[2].listeners.input.call(i[2]);
    };
    fill(0, 'DS1', '2', 'SBS allocation');
    ids['sup-add-row'].listeners.click();
    fill(1, 'QC1', '1.5', 'team meeting');
    ids['sup-submit'].listeners.click();
    const c = calls.pop();
    expect(c.fn).toBe('portal_submitSupplementalHours');
    const sent = JSON.parse(c.args[0]).entries;
    expect(sent.map(e => [e.person_code, e.hours, e.work_date, e.category, e.billable])).toEqual(
      [['DS1', 2, '2026-12-10', 'TRAINING', false], ['QC1', 1.5, '2026-12-10', 'TRAINING', false]]);
    expect(sent[1].notes).toBe('team meeting');
    c.ok(JSON.stringify({ ok: false, errors: ['Entry 1 (DS1 2026-12-10): Payroll for 2026-12 is locked'] }));
    expect(text(ids['sup-errors'])).toContain('is locked');
    ids['sup-submit'].listeners.click();
    calls.pop().ok(JSON.stringify({ ok: true, status: 'SUBMITTED', count: 2 }));
    expect(toasts.pop()).toEqual(['success', '2 entries submitted for approval']);
    expect(calls.pop().fn).toBe('portal_getSupplementalForm');   // reload
    expect(_sup.rows).toHaveLength(1);
  });
});

function approvals(over) {
  return Object.assign({ self_code: 'THR',
    pending: [
      { event_id: 'E1', period_id: '2026-12', person_code: 'DS1', category: 'TRAINING', hours: 2, work_date: '2026-12-08',
        client_code: 'TEST-CLIENT', billable: true, notes: 'onboarding', submitted_by: 'TLM', submitted_at: '2026-12-09T10:00:00Z' },
      { event_id: 'E2', period_id: '2026-11', person_code: 'THR', category: 'ADMIN', hours: 1, work_date: '2026-11-28',
        client_code: '', billable: false, notes: 'payroll prep', submitted_by: 'TCEO', submitted_at: '2026-11-29T10:00:00Z' }],
    dashboard: { period_id: '2026-12', locked: false, hours_by_status: { PENDING_APPROVAL: 2, APPROVED: 5, REJECTED: 1 },
                 approved_billable_hours: 3 } }, over || {});
}

describe('Supplemental Hours Approvals (CEO/HR)', () => {
  test('groups pending by month, shows the summary, and never offers approve on the approver\'s own hours', () => {
    _supa.data = approvals(); renderSupApprovals_();
    const t = text(ids['supa-body']);
    expect(t.indexOf('2026-12 — 1 pending')).toBeLessThan(t.indexOf('2026-11 — 1 pending'));
    expect(t).toContain('TEST-CLIENT · billable');
    expect(t).toContain('Your own hours — another approver must decide');
    expect(buttons(ids['supa-body']).map(b => b.textContent)).toEqual(['✓ Approve', '✕ Reject']);
    expect(ids['supa-summary'].textContent).toBe('2026-12: 5h approved (3h billable) · 2h pending · 1h rejected');
    expect(ids['supa-period'].children.map(o => o.value)).toEqual(['2026-12', '2026-11', '2026-10', '2026-09', '2026-08', '2026-07']);
  });

  test('approve sends event + period; reject asks for a reason first', () => {
    _supa.data = approvals(); renderSupApprovals_();
    buttons(ids['supa-body'])[0].listeners.click();
    expect(calls.pop()).toMatchObject({ fn: 'portal_approveSupplementalHours', args: ['E1', '2026-12'] });
    buttons(ids['supa-body'])[1].listeners.click();               // Reject → reason box
    const reason = inputs(ids['supa-body'], 'text')[0];
    reason.value = ' not training ';
    buttons(ids['supa-body']).find(b => b.textContent === 'Confirm reject').listeners.click();
    expect(calls.pop()).toMatchObject({ fn: 'portal_rejectSupplementalHours', args: ['E1', 'not training', '2026-12'] });
  });

  test('bulk: ticked entries only; nothing ticked → toast, no call; skipped reasons surface', () => {
    _supa.data = approvals(); renderSupApprovals_();
    ids['supa-approve-selected'].listeners.click();
    expect(calls).toHaveLength(0);
    const ck = inputs(ids['supa-body'], 'checkbox');
    expect(ck[1].disabled).toBe(true);                           // own hours
    ck[0].checked = true; ck[0].listeners.change.call(ck[0]);
    ids['supa-approve-selected'].listeners.click();
    const c = calls.pop();
    expect(JSON.parse(c.args[0])).toEqual([{ event_id: 'E1', period_id: '2026-12' }]);
    c.ok(JSON.stringify({ ok: true, applied: ['E1'], skipped: [{ event_id: 'X', errors: ['Entry is already approved'] }] }));
    expect(toasts.pop()).toEqual(['error', 'Approved 1 · 1 skipped: Entry is already approved']);
  });

  test('empty pending list', () => {
    _supa.data = approvals({ pending: [] }); renderSupApprovals_();
    expect(text(ids['supa-body'])).toContain('Nothing waiting for approval.');
    expect(ids['supa-approve-selected'].style.display).toBe('none');
  });
});

test('Preview-As hides both supplemental panels; real session shows them by permission', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/07-portal/PortalView.html'), 'utf8');
  expect(html).toMatch(/document\.getElementById\('sup-section'\)\.style\.display = 'none';\s*document\.getElementById\('supa-section'\)\.style\.display = 'none';/);
  expect(html).toMatch(/if \(_data\.perms\.canSubmitSupplemental\)/);
  expect(html).toMatch(/if \(_data\.perms\.canApproveSupplemental\)/);
});
