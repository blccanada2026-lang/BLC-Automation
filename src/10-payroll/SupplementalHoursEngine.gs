// ============================================================
// SupplementalHoursEngine.gs — BLC Nexus T10 Payroll
// src/10-payroll/SupplementalHoursEngine.gs
//
// Priority 2 (2026-12-10). READ-ONLY business logic for supplemental hours
// (training / admin / meetings / special / misc). No writes — the two
// handlers write FACT_SUPPLEMENTAL_HOURS; this module decides what is valid
// and what each entry's current status is.
//
// DATA MODEL (append-only, A5):
//   Submission row: status PENDING_APPROVAL, ref_event_id blank. Its
//     event_id IS the entry id.
//   Decision row:   status APPROVED | REJECTED, ref_event_id = the entry id,
//     approved_by = CEO/HR person_code, approval_notes = reason.
//   An entry's status = its latest decision row, else PENDING_APPROVAL.
//   period_id = month of work_date ('YYYY-MM'); partition = period_id.
//
// PAY (CTO decision 8): supplemental pay = hours × pay_design, INR. ALL staff
// rates are INR — no FX conversion anywhere in supplemental code. Only
// APPROVED hours count (decision 10).
//
// LATE HOURS: a LOCKED payroll month rejects new entries and decisions
// (decision 9 — CEO unlocks first). Before the lock, hours approved after
// a payroll run are still paid: supplemental pay is its own
// PAYROLL_SUPPLEMENTAL ledger row keyed per approved entry (Raj
// 2026-12-10), so a re-run pays only the newly approved entries.
//
// Public API:
//   CATEGORIES, STATUS, periodOf(workDate)
//   getEntries(periodId)                → every entry with its current status
//   getEntry(eventId, periodId)
//   getPendingApprovals(periodId?)      → PENDING entries (blank = this + last month)
//   getApprovedHours(personCode, periodId) → { total_hours, by_category, entries }
//   getApprovedHoursByPerson(periodId)  → { PC: { total_hours, by_category } }  (payroll)
//   getSupplementalDashboard(periodId)
//   getTeamCodes(tlCode, asOfDate)      → direct reports (supervisor_code = TL)
//   canSubmitFor(actor, personCode, asOfDate) → { ok, error? }
//   validateSubmission(sub, now?)       → { valid, errors, clean }
//   validateDecision(entry, decision, actor) → { valid, errors }
// ============================================================

var SupplementalHoursEngine = (function () {

  var MODULE = 'SupplementalHoursEngine';

  var CATEGORIES = ['TRAINING', 'ADMIN', 'MEETINGS', 'SPECIAL', 'MISC'];
  var STATUS = { PENDING: 'PENDING_APPROVAL', APPROVED: 'APPROVED', REJECTED: 'REJECTED' };
  var MAX_HOURS_PER_ENTRY = 24;

  function table_() { return Config.TABLES.FACT_SUPPLEMENTAL_HOURS; }
  function up_(v) { return String(v == null ? '' : v).trim().toUpperCase(); }
  function isoOf_(v) { return v instanceof Date ? v.toISOString() : String(v || ''); }
  function num_(v) { var n = parseFloat(v); return isNaN(n) ? 0 : n; }
  function round2_(n) { return Math.round(n * 100) / 100; }
  function truthy_(v) { var s = up_(v); return v === true || s === 'TRUE' || s === 'YES' || s === '1'; }

  /** 'YYYY-MM-DD' (or Date) → 'YYYY-MM' in the script time zone; '' if invalid. */
  function dateOf_(v) {
    if (v instanceof Date) {
      return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    }
    var s = String(v || '').trim().substring(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
    var d = new Date(s + 'T00:00:00Z');
    if (isNaN(d.getTime()) || d.toISOString().substring(0, 10) !== s) return '';   // rejects 2026-02-30
    return s;
  }
  function periodOf(workDate) { var d = dateOf_(workDate); return d ? d.substring(0, 7) : ''; }
  function todayIso_(now) {
    return Utilities.formatDate(now || new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  function prevPeriod_(p) {
    var y = +p.substring(0, 4), m = +p.substring(5, 7) - 1;
    if (m === 0) { y--; m = 12; }
    return y + '-' + (m < 10 ? '0' : '') + m;
  }

  // ── reads ───────────────────────────────────────────────────

  function readRows_(periodId) {
    try {
      return DAL.readAll(table_(), { callerModule: MODULE, periodId: periodId });
    } catch (e) {
      if (e.code === 'SHEET_NOT_FOUND') return [];
      throw e;
    }
  }

  /**
   * Every entry in the month with its current status.
   * @param {string} periodId 'YYYY-MM'
   * @returns {Object[]} newest submissions first
   */
  function getEntries(periodId) {
    var rows = readRows_(periodId);
    var entries = {}, order = [], decisions = {};
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i], ref = String(r.ref_event_id || '').trim();
      if (ref) {
        var prev = decisions[ref];
        if (!prev || isoOf_(r.created_at) >= isoOf_(prev.created_at)) decisions[ref] = r;
        continue;
      }
      var id = String(r.event_id || '').trim();
      if (!id || entries[id]) continue;
      entries[id] = {
        event_id: id, period_id: String(r.period_id || periodId), person_code: up_(r.person_code),
        category: up_(r.category), hours: num_(r.hours), work_date: dateOf_(r.work_date),
        client_code: up_(r.client_code), billable: truthy_(r.billable), notes: String(r.notes || ''),
        status: STATUS.PENDING, submitted_by: up_(r.submitted_by), submitted_role: String(r.actor_role || ''),
        submitted_at: isoOf_(r.created_at), approved_by: '', approval_notes: '', decided_at: ''
      };
      order.push(id);
    }
    var out = order.map(function (id) {
      var e = entries[id], d = decisions[id];
      if (d) {
        var st = up_(d.status);
        if (st === STATUS.APPROVED || st === STATUS.REJECTED) {
          e.status = st; e.approved_by = up_(d.approved_by);
          e.approval_notes = String(d.approval_notes || ''); e.decided_at = isoOf_(d.created_at);
        }
      }
      return e;
    });
    out.sort(function (a, b) { return a.submitted_at < b.submitted_at ? 1 : a.submitted_at > b.submitted_at ? -1 : 0; });
    return out;
  }

  function getEntry(eventId, periodId) {
    var id = String(eventId || '').trim();
    var list = getEntries(periodId);
    for (var i = 0; i < list.length; i++) if (list[i].event_id === id) return list[i];
    return null;
  }

  /**
   * PENDING_APPROVAL entries. Blank periodId → this month and last month
   * (pending hours rarely sit longer; the dashboard can ask for any month).
   */
  function getPendingApprovals(periodId, now) {
    var periods = periodId ? [String(periodId)] : (function () {
      var cur = todayIso_(now).substring(0, 7);
      return [cur, prevPeriod_(cur)];
    }());
    var out = [];
    periods.forEach(function (p) {
      getEntries(p).forEach(function (e) { if (e.status === STATUS.PENDING) out.push(e); });
    });
    return out;
  }

  function summarise_(entries) {
    var byCat = {}, total = 0;
    entries.forEach(function (e) {
      byCat[e.category] = round2_((byCat[e.category] || 0) + e.hours);
      total += e.hours;
    });
    return { total_hours: round2_(total), by_category: byCat };
  }

  /** Approved hours for one person+month (paystub breakdown by category). */
  function getApprovedHours(personCode, periodId) {
    var pc = up_(personCode);
    var approved = getEntries(periodId).filter(function (e) {
      return e.status === STATUS.APPROVED && e.person_code === pc;
    });
    var s = summarise_(approved);
    s.entries = approved;
    return s;
  }

  /** { PC: { total_hours, by_category } } for every person with approved hours — payroll input. */
  function getApprovedHoursByPerson(periodId) {
    var byPerson = {};
    getEntries(periodId).forEach(function (e) {
      if (e.status !== STATUS.APPROVED) return;
      (byPerson[e.person_code] = byPerson[e.person_code] || []).push(e);
    });
    var out = {};
    Object.keys(byPerson).forEach(function (pc) { out[pc] = summarise_(byPerson[pc]); });
    return out;
  }

  /** CEO/HR overview for one month. */
  function getSupplementalDashboard(periodId) {
    var entries = getEntries(periodId);
    var totals = {}; totals[STATUS.PENDING] = 0; totals[STATUS.APPROVED] = 0; totals[STATUS.REJECTED] = 0;
    var counts = {}; counts[STATUS.PENDING] = 0; counts[STATUS.APPROVED] = 0; counts[STATUS.REJECTED] = 0;
    var byCategory = {}, byPerson = {}, billableApproved = 0;
    CATEGORIES.forEach(function (c) { byCategory[c] = 0; });
    entries.forEach(function (e) {
      totals[e.status] = round2_(totals[e.status] + e.hours);
      counts[e.status]++;
      if (e.status !== STATUS.APPROVED) return;
      byCategory[e.category] = round2_((byCategory[e.category] || 0) + e.hours);
      byPerson[e.person_code] = round2_((byPerson[e.person_code] || 0) + e.hours);
      if (e.billable) billableApproved = round2_(billableApproved + e.hours);
    });
    var st = PayrollPeriodState.getLock(periodId);
    return {
      period_id: periodId, locked: st.locked, entries: entries,
      hours_by_status: totals, count_by_status: counts,
      approved_by_category: byCategory, approved_by_person: byPerson,
      approved_billable_hours: billableApproved
    };
  }

  // ── roster / scope ──────────────────────────────────────────

  // Roster rows valid on asOfDate — the same active + effective-window
  // filter as PayrollEngine.buildStaffCache_ (decision 11). Duplicate
  // valid rows: the later effective_from wins (payroll itself refuses them).
  function rosterAsOf_(asOfDate) {
    var rows;
    try { rows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: MODULE }); }
    catch (e) { if (e.code === 'SHEET_NOT_FOUND') return {}; throw e; }
    var out = {};
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!truthy_(r.active)) continue;
      var code = up_(r.person_code);
      if (!code) continue;
      var from = dateOf_(r.effective_from), to = dateOf_(r.effective_to);
      if (from && from > asOfDate) continue;
      if (to && to < asOfDate) continue;
      if (out[code] && out[code].effective_from > from) continue;
      out[code] = { person_code: code, name: String(r.name || code), role: up_(r.role),
                    supervisor_code: up_(r.supervisor_code), effective_from: from };
    }
    return out;
  }

  /** Person codes whose supervisor_code = tlCode on asOfDate (direct reports). */
  function getTeamCodes(tlCode, asOfDate) {
    var tl = up_(tlCode), roster = rosterAsOf_(asOfDate || todayIso_());
    return Object.keys(roster).filter(function (pc) { return roster[pc].supervisor_code === tl && pc !== tl; }).sort();
  }

  /**
   * People this actor may submit for, as of a date (portal dropdown).
   * @returns {Object[]} [{ person_code, name }]
   */
  function getSubmittablePeople(actor, asOfDate) {
    var scope  = RBAC.getActionScope(actor, RBAC.ACTIONS.SUPPLEMENTAL_HOURS_SUBMIT);
    var roster = rosterAsOf_(asOfDate || todayIso_());
    var self   = up_(actor.personCode);
    var codes  = Object.keys(roster).filter(function (pc) {
      if (scope === RBAC.SCOPES.ALL) return true;
      if (scope === RBAC.SCOPES.TEAM) return roster[pc].supervisor_code === self && pc !== self;
      return false;
    }).sort();
    return codes.map(function (pc) { return { person_code: pc, name: roster[pc].name }; });
  }

  /**
   * Scope check (decision 11). TEAM_LEAD: only staff whose supervisor_code
   * on work_date is the TL — never themselves. PM/CEO/HR: anyone on the
   * roster that day. Everyone else: nobody.
   */
  function canSubmitFor(actor, personCode, asOfDate) {
    var pc = up_(personCode), self = up_(actor.personCode);
    var roster = rosterAsOf_(asOfDate);
    if (!roster[pc]) return { ok: false, error: pc + ' is not an active staff member on ' + asOfDate };
    var scope = RBAC.getActionScope(actor, RBAC.ACTIONS.SUPPLEMENTAL_HOURS_SUBMIT);
    if (scope === RBAC.SCOPES.ALL) return { ok: true };
    if (scope === RBAC.SCOPES.TEAM && pc !== self && roster[pc].supervisor_code === self) return { ok: true };
    return { ok: false, error: (actor.role || 'This role') + ' may only submit supplemental hours for their own team ' +
                               '(staff whose supervisor is ' + self + ')' };
  }

  function clientExists_(clientCode) {
    var rows;
    try { rows = DAL.readAll(Config.TABLES.DIM_CLIENT_MASTER, { callerModule: MODULE }); }
    catch (e) { if (e.code === 'SHEET_NOT_FOUND') return false; throw e; }
    for (var i = 0; i < rows.length; i++) {
      if (up_(rows[i].client_code) !== clientCode) continue;
      var a = up_(rows[i].active);
      if (a === '' || truthy_(rows[i].active)) return true;
    }
    return false;
  }

  /** Active clients for the form's client dropdown: [{ client_code, client_name }]. */
  function getActiveClients() {
    var rows;
    try { rows = DAL.readAll(Config.TABLES.DIM_CLIENT_MASTER, { callerModule: MODULE }); }
    catch (e) { if (e.code === 'SHEET_NOT_FOUND') return []; throw e; }
    var seen = {}, out = [];
    rows.forEach(function (r) {
      var cc = up_(r.client_code), a = up_(r.active);
      if (!cc || seen[cc] || !(a === '' || truthy_(r.active))) return;
      seen[cc] = true;
      out.push({ client_code: cc, client_name: String(r.client_name || cc) });
    });
    return out.sort(function (x, y) { return x.client_code < y.client_code ? -1 : 1; });
  }

  /** Entries this person submitted, this month and last (TL's "my submissions" list). */
  function getSubmittedBy(submitterCode, now) {
    var me = up_(submitterCode), cur = todayIso_(now).substring(0, 7), out = [];
    [cur, prevPeriod_(cur)].forEach(function (p) {
      getEntries(p).forEach(function (e) { if (e.submitted_by === me) out.push(e); });
    });
    return out;
  }

  /**
   * Business validation of one submission (shape is ValidationEngine's job).
   * @param {{ person_code, category, hours, work_date, client_code?, billable?, notes? }} sub
   * @param {Date=} now
   * @param {Object=} stateCache  { periodId: PayrollPeriodState.getState(...) } shared across a batch
   * @returns {{ valid: boolean, errors: string[], clean: Object }}
   */
  function validateSubmission(sub, now, stateCache) {
    var errors = [];
    var category = up_(sub.category);
    var hours    = Number(sub.hours);
    var workDate = dateOf_(sub.work_date);
    var client   = up_(sub.client_code);
    var billable = truthy_(sub.billable);
    var person   = up_(sub.person_code);

    if (!person) errors.push('person_code is required');
    if (CATEGORIES.indexOf(category) === -1) errors.push('category must be one of ' + CATEGORIES.join(', '));
    if (!(hours > 0) || hours > MAX_HOURS_PER_ENTRY) errors.push('hours must be more than 0 and at most ' + MAX_HOURS_PER_ENTRY);
    if (!workDate) errors.push('work_date must be a valid YYYY-MM-DD date');
    else if (workDate > todayIso_(now)) errors.push('work_date ' + workDate + ' is in the future');
    if (billable && !client) errors.push('billable hours need a client');
    if (client && !clientExists_(client)) errors.push('client ' + client + ' is not an active client');
    if (!String(sub.notes || '').trim()) errors.push('notes are required — say what the hours were for');

    var periodId = workDate ? workDate.substring(0, 7) : '';
    if (periodId && person && errors.length === 0) {
      var st = stateCache ? (stateCache[periodId] = stateCache[periodId] || PayrollPeriodState.getState(periodId))
                          : PayrollPeriodState.getState(periodId);
      if (st.lock.locked) errors.push('Payroll for ' + periodId + ' is locked — the CEO must unlock it before hours can be added');
    }

    return {
      valid: errors.length === 0, errors: errors,
      clean: { person_code: person, category: category, hours: hours, work_date: workDate, period_id: periodId,
               client_code: client, billable: billable, notes: String(sub.notes || '').trim() }
    };
  }

  /**
   * Can this actor approve/reject this entry now?
   * @param {Object|null} entry     from getEntry
   * @param {string} decision       APPROVED | REJECTED
   * @param {Object} actor
   * @param {Object=} state         PayrollPeriodState.getState(entry.period_id), to share one read in a batch
   */
  function validateDecision(entry, decision, actor, state) {
    var errors = [];
    if (!entry) return { valid: false, errors: ['Entry not found'] };
    if (decision !== STATUS.APPROVED && decision !== STATUS.REJECTED) errors.push('decision must be APPROVED or REJECTED');
    if (entry.status !== STATUS.PENDING) errors.push('Entry is already ' + entry.status.toLowerCase());
    if (entry.person_code === up_(actor.personCode)) errors.push('You cannot approve or reject your own supplemental hours');
    if (errors.length === 0) {
      var st = state || PayrollPeriodState.getState(entry.period_id);
      if (st.lock.locked) errors.push('Payroll for ' + entry.period_id + ' is locked — the CEO must unlock it first');
    }
    return { valid: errors.length === 0, errors: errors };
  }

  return {
    CATEGORIES: CATEGORIES, STATUS: STATUS, MAX_HOURS_PER_ENTRY: MAX_HOURS_PER_ENTRY,
    periodOf: periodOf,
    getEntries: getEntries, getEntry: getEntry,
    getPendingApprovals: getPendingApprovals,
    getApprovedHours: getApprovedHours, getApprovedHoursByPerson: getApprovedHoursByPerson,
    getSupplementalDashboard: getSupplementalDashboard,
    getTeamCodes: getTeamCodes, getSubmittablePeople: getSubmittablePeople, canSubmitFor: canSubmitFor,
    getActiveClients: getActiveClients, getSubmittedBy: getSubmittedBy,
    validateSubmission: validateSubmission, validateDecision: validateDecision
  };

}());
