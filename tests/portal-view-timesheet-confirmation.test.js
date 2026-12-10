/**
 * portal-view-timesheet-confirmation.test.js — Priority 1 steps 5–6 (2026-12-09)
 * Runs the "Confirm My Hours" + CEO/HR tracker client JS extracted from
 * PortalView.html against a minimal fake DOM, capturing TOKEN_RUN calls.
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
   'tsc-load-self', 'tst-section', 'tst-body', 'tst-period', 'tst-period-label', 'tst-summary', 'tst-refresh', 'tst-remind-all']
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
});

function timesheet(over) {
  return Object.assign({ period_id: '2026-12B', person_code: 'DS1', period_closed: true, total_hours: 6, on_behalf: false,
    can_act_for_others: false, periods: ['2026-12B', '2026-12A'], self_code: 'DS1',
    clients: [{ client_code: 'TEST-CLIENT', client_name: 'Test Client', total_hours: 6, entries_hash: 'v1:abc', status: 'PENDING',
      changed_since_confirmed: false, dispute_notes: '', locked: false,
      lines: [{ work_date: '2026-12-20', job_number: 'BLC-90001', client_job_ref: 'R1', product: 'Test Prod', hours: 6 }] }] }, over || {});
}

describe('Confirm My Hours', () => {
  test('renders one card per client with the job lines and Confirm/Dispute', () => {
    renderTsConfirm_(timesheet());
    const body = ids['tsc-body'];
    expect(text(body)).toContain('Test Client');
    expect(text(body)).toContain('BLC-90001');
    expect(buttons(body).map(b => b.textContent)).toEqual(['✅ Confirm', '❌ Dispute', 'Submit dispute']);
    expect(ids['tsc-behalf-wrap'].style.display).toBe('none');
  });

  test('Confirm sends the exact total + hash the person saw', () => {
    renderTsConfirm_(timesheet());
    buttons(ids['tsc-body'])[0].listeners.click();
    expect(calls[0].fn).toBe('portal_confirmTimesheet');
    expect(JSON.parse(calls[0].args[0])).toEqual({ period_id: '2026-12B', client_code: 'TEST-CLIENT', total_hours: 6,
      entries_hash: 'v1:abc', person_code: '' });
  });

  test('Dispute requires notes before anything is sent', () => {
    renderTsConfirm_(timesheet());
    const [, dispute, submit] = buttons(ids['tsc-body']);
    dispute.listeners.click();
    submit.listeners.click();
    expect(calls).toHaveLength(0);
    expect(toasts[0][0]).toBe('error');
    all(ids['tsc-body'], n => n.tag === 'textarea')[0].value = 'missing 1h';
    submit.listeners.click();
    expect(calls[0].fn).toBe('portal_disputeTimesheet');
    expect(JSON.parse(calls[0].args[0]).dispute_notes).toBe('missing 1h');
  });

  test('confirmed → Confirm hidden; on-behalf view sends person_code and shows the warning', () => {
    renderTsConfirm_(timesheet({ on_behalf: true, can_act_for_others: true,
      clients: [Object.assign(timesheet().clients[0], { status: 'CONFIRMED', acted_at: '2026-12-17T10:00:00Z' })] }));
    expect(text(ids['tsc-body'])).toContain("reviewing DS1's hours");
    expect(ids['tsc-behalf-wrap'].style.display).toBe('inline');
    const [ok, dispute] = buttons(ids['tsc-body']);
    expect(ok.style.display).toBe('none');
    dispute.listeners.click();
    all(ids['tsc-body'], n => n.tag === 'textarea')[0].value = 'x';
    buttons(ids['tsc-body'])[2].listeners.click();
    expect(JSON.parse(calls[0].args[0]).person_code).toBe('DS1');
  });

  test('open period → no action buttons; HOURS_CHANGED reply reloads', () => {
    renderTsConfirm_(timesheet({ period_closed: false }));
    expect(buttons(ids['tsc-body'])).toHaveLength(0);
    renderTsConfirm_(timesheet());
    buttons(ids['tsc-body'])[0].listeners.click();
    calls[0].ok(JSON.stringify({ ok: false, errors: ['HOURS_CHANGED: x'] }));
    expect(toasts[0][1]).toMatch(/changed since this page loaded/);
    expect(calls[1].fn).toBe('portal_getMyTimesheetForConfirmation');
  });
});

describe('Tracker', () => {
  const dash = (clients) => ({ period_id: '2026-12B', period_closed: true, periods: ['2026-12B'],
    summary: { people: 2, confirmed: 1, pending: 1, disputed: 0, clients: 1, ready_clients: 0, locked_clients: 0 }, clients });
  const client = (over) => Object.assign({ client_code: 'TEST-CLIENT', client_name: 'Test Client', total_hours: 8, state: 'IN_PROGRESS',
    confirmed_count: 1, total_count: 2, locked: false, designers: [
      { person_code: 'DS1', name: 'Test Designer', total_hours: 6, status: 'CONFIRMED' },
      { person_code: 'QC1', name: 'Test QC', total_hours: 2, status: 'PENDING', changed_since_confirmed: true }] }, over || {});

  test('shows X of Y, statuses and notes; Mark as Sent needs two clicks', () => {
    renderTsTracker_(dash([client()]));
    const body = ids['tst-body'];
    expect(text(body)).toContain('1 of 2 confirmed');
    expect(text(body)).toContain('Hours changed since last action');
    const mark = buttons(body).find(b => b.textContent === '📤 Mark as Sent');
    mark.listeners.click();
    expect(calls).toHaveLength(0);
    expect(mark.textContent).toMatch(/send anyway/);
    mark.listeners.click();
    expect(calls[0]).toMatchObject({ fn: 'portal_markClientSentToClient', args: ['2026-12B', 'TEST-CLIENT'] });
  });

  test('LOCKED client has no Mark as Sent; "confirm for them" only for non-confirmed people', () => {
    global._data = { perms: { canUnlockTimesheet: false } };
    ids['tsc-section'].style.display = 'block';
    renderTsTracker_(dash([client({ state: 'LOCKED', locked: true, sent_at: '2026-12-17T10:00:00Z', sent_by: 'THR' })]));
    const bs = buttons(ids['tst-body']).map(b => b.textContent);
    expect(bs).toEqual(['Review / confirm for them']);
    expect(text(ids['tst-body'])).toContain('Sent 2026-12-17 by THR');
    buttons(ids['tst-body'])[0].listeners.click();
    expect(calls[0].fn).toBe('portal_getMyTimesheetForConfirmation');
    expect(calls[0].args).toEqual(['2026-12B', 'QC1']);
  });
});

test('Unlock: shown only to CEO on a LOCKED client; asks for a reason first, then calls the server', () => {
  const locked = { period_id: '2026-12B', period_closed: true, periods: ['2026-12B'],
    summary: { people: 1, confirmed: 0, pending: 1, disputed: 0, clients: 1, ready_clients: 0, locked_clients: 1 },
    clients: [{ client_code: 'TEST-CLIENT', client_name: 'Test Client', total_hours: 2, state: 'LOCKED', locked: true,
                sent_at: '2026-12-17T10:00:00Z', confirmed_count: 0, total_count: 1, designers: [] }] };
  global._data = { perms: { canUnlockTimesheet: false } };
  renderTsTracker_(locked);
  expect(buttons(ids['tst-body'])).toHaveLength(0);
  global._data = { perms: { canUnlockTimesheet: true } };
  renderTsTracker_(locked);
  const u = buttons(ids['tst-body'])[0];
  expect(u.textContent).toBe('🔓 Unlock');
  u.listeners.click();
  expect(calls).toHaveLength(0);
  all(ids['tst-body'], n => n.tag === 'input')[0].value = 'sent by mistake';
  u.listeners.click();
  expect(calls[0]).toMatchObject({ fn: 'portal_unlockClientSent', args: ['2026-12B', 'TEST-CLIENT', 'sent by mistake'] });
  locked.clients[0].state = 'READY'; locked.clients[0].locked = false;
  renderTsTracker_(locked);
  expect(buttons(ids['tst-body']).map(b => b.textContent)).toEqual(['📤 Mark as Sent']);
});

test('changed after a dispute: card asks to review again and keeps the earlier dispute note', () => {
  renderTsConfirm_(timesheet({ clients: [Object.assign(timesheet().clients[0],
    { status: 'PENDING', changed_since_confirmed: true, last_action: 'DISPUTED', dispute_notes: 'should be 2h' })] }));
  const t = text(ids['tsc-body']);
  expect(t).toContain('changed after you last disputed them');
  expect(t).toContain('Earlier dispute: should be 2h');
  expect(buttons(ids['tsc-body'])[0].style.display).not.toBe('none');   // Confirm offered again
});
