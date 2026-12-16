// ============================================================
// TimesheetConfirmationEngine.gs — BLC Nexus T11 Reporting
// src/11-reporting/TimesheetConfirmationEngine.gs
//
// LOAD ORDER: T11, after ClientTimesheetEngine.gs.
// DEPENDENCIES: Config (T0), DAL (T1), ClientTimesheetEngine (T11)
//
// Priority 1 (2026-12-09) — designers confirm or dispute their own hours
// per semi-monthly period and client before a client timesheet is sent.
// READ-ONLY: this engine never writes. TimesheetConfirmationHandler
// (queue handler, step 3) writes FACT_TIMESHEET_CONFIRMATIONS and calls
// validateSubmission() here first.
//
// What a person confirms is EXACTLY what the client timesheet shows:
// ClientTimesheetEngine's aggregation (one line per job + person, under the
// earliest work date, corrections netted, half-month window). Nothing is
// re-derived here.
//
// Status rules (per person + period + client):
//   - latest FACT row wins (sheet order — created_at may come back as a Date)
//   - CONFIRMED counts only while its total_hours AND entries_hash still
//     match today's lines; otherwise PENDING with changed_since_confirmed
//   - DISPUTED holds only while the disputed lines are unchanged; once the
//     hours change (typically HR fixing what was disputed) it is PENDING
//     again with changed_since_confirmed — the person must review the new
//     lines. The old dispute note stays visible (dispute_notes, last_action).
//   - a client is ready only if it has ≥1 person and ALL are CONFIRMED
//   - client state: LOCKED (CEO/HR marked it sent — a SENT_TO_CLIENT row;
//     the latest SENT_TO_CLIENT / UNLOCK_SENT row decides, CEO can unlock)
//     > READY > IN_PROGRESS ("X of Y"). Confirmations after the lock are
//     still accepted and shown; they just no longer hold anything up.
//
// Partition: FACT_TIMESHEET_CONFIRMATIONS|<month of the confirmed period>.
// ============================================================

var TimesheetConfirmationEngine = (function () {

  var MODULE  = 'TimesheetConfirmationEngine';
  var TABLE   = 'FACT_TIMESHEET_CONFIRMATIONS';
  var ACTIONS = { CONFIRMED: 'CONFIRMED', DISPUTED: 'DISPUTED', SENT_TO_CLIENT: 'SENT_TO_CLIENT', UNLOCK_SENT: 'UNLOCK_SENT',
                  REMINDER_SENT: 'REMINDER_SENT' };   // REMINDER_SENT: person_code, client '', dispute_notes = stage
  var STATUS  = { PENDING: 'PENDING', CONFIRMED: 'CONFIRMED', DISPUTED: 'DISPUTED' };
  var CLIENT_STATE = { LOCKED: 'LOCKED', READY: 'READY', IN_PROGRESS: 'IN_PROGRESS' };
  var PERIOD_RE = /^\d{4}-\d{2}[AB]$/;

  // ── helpers ──────────────────────────────────────────────

  function round2_(n) { return Math.round(Number(n) * 100) / 100; }

  function ymdStr_(d) {
    if (!(d instanceof Date)) return String(d || '');
    var m = d.getMonth() + 1, day = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (day < 10 ? '0' : '') + day;
  }

  function requirePeriod_(periodId) {
    var p = String(periodId || '').trim();
    if (!PERIOD_RE.test(p)) throw new Error(MODULE + ': invalid period "' + periodId + '" (expected YYYY-MMA or YYYY-MMB)');
    return p;
  }

  /** Partition key for a semi-monthly period: '2026-12B' → '2026-12'. */
  function partitionOf(periodId) { return requirePeriod_(periodId).substring(0, 7); }

  /**
   * Stable fingerprint of the lines a person confirms for one client:
   * sorted "job:hours" pairs, FNV-1a 32-bit, 'v1:' + hex. Changes when hours move
   * between jobs even if the total is unchanged.
   * @param {Array<{job_number:string, hours:number}>} lines
   * @returns {string}
   */
  function hashLines(lines) {
    var parts = (lines || []).map(function (l) {
      return String(l.job_number) + ':' + round2_(l.hours).toFixed(2);
    }).sort();
    var s = parts.join('|'), h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul ? Math.imul(h, 0x01000193) : (h * 0x01000193) | 0;
    }
    // 'v1:' prefix keeps the value text in Sheets (a bare all-digit or
    // '12e45678'-shaped hex would be coerced to a number and never match
    // again) and versions the algorithm.
    return 'v1:' + ('0000000' + (h >>> 0).toString(16)).slice(-8);
  }

  /**
   * Most recent CLOSED half-month: on the 1st–15th that is the previous
   * month's B half; from the 16th it is this month's A half.
   */
  function getDefaultPeriod(now) {
    var d = now || new Date();
    var y = d.getFullYear(), m = d.getMonth() + 1, half = 'A';
    if (d.getDate() <= 15) { m -= 1; half = 'B'; if (m === 0) { m = 12; y -= 1; } }
    return y + '-' + (m < 10 ? '0' : '') + m + half;
  }

  /** The n most recent closed half-month periods, newest first. */
  function getRecentPeriods(n, now) {
    var out = [getDefaultPeriod(now)];
    while (out.length < (n || 6)) {
      var last = out[out.length - 1], y = +last.substring(0, 4), m = +last.substring(5, 7);
      if (last.charAt(7) === 'B') { out.push(last.substring(0, 7) + 'A'); continue; }
      m -= 1; if (m === 0) { m = 12; y -= 1; }
      out.push(y + '-' + (m < 10 ? '0' : '') + m + 'B');
    }
    return out;
  }

  function truthy_(v) { return v === true || String(v).toUpperCase() === 'TRUE'; }

  function isoOf_(v) { return v instanceof Date ? v.toISOString() : String(v || ''); }

  /** True once the period's last day has fully passed (confirmation window open). */
  function isPeriodClosed(periodId, now) {
    var p = ClientTimesheetEngine.parsePeriod_(requirePeriod_(periodId));
    var dayAfter = new Date(p.toDate.getFullYear(), p.toDate.getMonth(), p.toDate.getDate() + 1);
    return (now || new Date()) >= dayAfter;
  }

  // ── reads ────────────────────────────────────────────────

  // { PERSON → { CLIENT → { lines, total, hash } } } from the client-timesheet aggregation.
  function buildIndex_(periodId) {
    var entries = ClientTimesheetEngine.getAllEntries(periodId) || [];
    var idx = {};
    for (var i = 0; i < entries.length; i++) {
      var e  = entries[i];
      var pc = String(e.designer_code || '').trim().toUpperCase();
      var cc = String(e.client_code   || '').trim().toUpperCase();
      if (!pc || !cc) continue;
      if (!idx[pc]) idx[pc] = {};
      if (!idx[pc][cc]) idx[pc][cc] = { lines: [], total: 0, hash: '' };
      idx[pc][cc].lines.push({
        job_number:     e.job_number,
        client_job_ref: e.client_job_ref,
        product:        e.job_type,
        work_date:      ymdStr_(e.work_date),
        hours:          round2_(e.hours),
        notes:          e.notes || ''
      });
    }
    Object.keys(idx).forEach(function (pc) {
      Object.keys(idx[pc]).forEach(function (cc) {
        var b = idx[pc][cc];
        b.lines.sort(function (a, z) {
          return a.work_date < z.work_date ? -1 : a.work_date > z.work_date ? 1
               : String(a.job_number) < String(z.job_number) ? -1 : 1;
        });
        b.total = round2_(b.lines.reduce(function (s, l) { return s + l.hours; }, 0));
        b.hash  = hashLines(b.lines);
      });
    });
    return idx;
  }

  // For this exact period_id: latest person row per "PERSON\x00CLIENT", and
  // the current lock per CLIENT: the latest SENT_TO_CLIENT / UNLOCK_SENT row
  // decides (UNLOCK_SENT → not locked; a later SENT_TO_CLIENT re-locks).
  function readRows_(periodId) {
    var rows;
    try {
      rows = DAL.readAll(Config.TABLES[TABLE] || TABLE, { callerModule: MODULE, periodId: partitionOf(periodId) }) || [];
    } catch (e) {
      if (e && e.code === 'SHEET_NOT_FOUND') return { latest: {}, sent: {}, reminders: {} };   // nothing yet this month
      throw e;
    }
    var latest = {}, sent = {}, reminders = {};
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (String(r.period_id || '').trim() !== periodId) continue;
      var cc = String(r.client_code || '').trim().toUpperCase();
      var act = String(r.action || '').trim();
      if (act === ACTIONS.SENT_TO_CLIENT) { sent[cc] = r; continue; }
      if (act === ACTIONS.UNLOCK_SENT)    { sent[cc] = null; continue; }
      var pc = String(r.person_code || '').trim().toUpperCase();
      if (act === ACTIONS.REMINDER_SENT) {
        if (!reminders[pc]) reminders[pc] = {};
        reminders[pc][String(r.dispute_notes || '').trim()] = r;   // stage → latest row
        continue;
      }
      if (act !== ACTIONS.CONFIRMED && act !== ACTIONS.DISPUTED) continue;
      latest[pc + '\x00' + cc] = r;
    }
    return { latest: latest, sent: sent, reminders: reminders };
  }

  function lockOf_(sentRow) {
    if (!sentRow) return { locked: false, sent_at: '', sent_by: '' };
    return { locked: true, sent_at: isoOf_(sentRow.created_at), sent_by: String(sentRow.created_by || '') };
  }

  function statusOf_(current, conf) {
    if (!conf) return { status: STATUS.PENDING, changed_since_confirmed: false, dispute_notes: '',
                        acted_at: '', acted_by: '', on_behalf: false, last_action: '' };
    var matches = String(conf.entries_hash || '') === current.hash &&
                  round2_(conf.total_hours) === current.total;
    var action  = String(conf.action || '').trim();
    var base = { acted_at: isoOf_(conf.created_at), acted_by: String(conf.created_by || ''),
                 on_behalf: truthy_(conf.confirmed_on_behalf), last_action: action };
    if (action === ACTIONS.DISPUTED) {
      return Object.assign({ status: matches ? STATUS.DISPUTED : STATUS.PENDING, changed_since_confirmed: !matches,
                             dispute_notes: String(conf.dispute_notes || '') }, base);
    }
    if (action === ACTIONS.CONFIRMED && matches) {
      return Object.assign({ status: STATUS.CONFIRMED, changed_since_confirmed: false, dispute_notes: '' }, base);
    }
    return Object.assign({ status: STATUS.PENDING, changed_since_confirmed: true, dispute_notes: '' }, base);
  }

  // ── public API ───────────────────────────────────────────

  /**
   * One person's lines for a period, grouped by client, with status per client.
   * @param {string} personCode
   * @param {string} periodId  'YYYY-MMA' | 'YYYY-MMB'
   * @returns {{ period_id, person_code, period_closed, total_hours, clients: Array }}
   */
  function getDesignerTimesheet(personCode, periodId) {
    periodId = requirePeriod_(periodId);
    var pc      = String(personCode || '').trim().toUpperCase();
    var mine    = buildIndex_(periodId)[pc] || {};
    var rr      = readRows_(periodId);
    var latest  = rr.latest;
    var clients = ClientTimesheetEngine.loadClientMap_();
    var out = { period_id: periodId, person_code: pc, period_closed: isPeriodClosed(periodId),
                total_hours: 0, clients: [] };
    Object.keys(mine).sort().forEach(function (cc) {
      var b = mine[cc];
      var st = statusOf_(b, latest[pc + '\x00' + cc]);
      var lk = lockOf_(rr.sent[cc]);
      out.clients.push({
        client_code: cc, client_name: (clients[cc] && clients[cc].client_name) || cc,
        total_hours: b.total, entries_hash: b.hash, lines: b.lines,
        status: st.status, changed_since_confirmed: st.changed_since_confirmed,
        dispute_notes: st.dispute_notes, acted_at: st.acted_at, acted_by: st.acted_by,
        on_behalf: st.on_behalf, last_action: st.last_action, locked: lk.locked, sent_at: lk.sent_at
      });
      out.total_hours += b.total;
    });
    out.total_hours = round2_(out.total_hours);
    return out;
  }

  /**
   * Every person with hours in the period, grouped by client, with status.
   * Everyone whose code appears on a client's lines must confirm — whatever
   * their roster role (designer, TL, QC, PM).
   * @param {string} periodId
   */
  function getConfirmationStatus(periodId) {
    periodId = requirePeriod_(periodId);
    var idx     = buildIndex_(periodId);
    var rr      = readRows_(periodId);
    var latest  = rr.latest;
    var names   = ClientTimesheetEngine.loadStaffMap_();
    var clients = ClientTimesheetEngine.loadClientMap_();
    var byClient = {}, persons = [];
    var summary = { people: 0, confirmed: 0, pending: 0, disputed: 0, clients: 0, ready_clients: 0, locked_clients: 0 };

    Object.keys(idx).sort().forEach(function (pc) {
      var worst = STATUS.CONFIRMED, pClients = [];
      Object.keys(idx[pc]).sort().forEach(function (cc) {
        var b  = idx[pc][cc];
        var st = statusOf_(b, latest[pc + '\x00' + cc]);
        if (!byClient[cc]) byClient[cc] = [];
        byClient[cc].push({ person_code: pc, name: names[pc] || pc, total_hours: b.total,
                            status: st.status, changed_since_confirmed: st.changed_since_confirmed,
                            dispute_notes: st.dispute_notes, acted_at: st.acted_at,
                            acted_by: st.acted_by, on_behalf: st.on_behalf, last_action: st.last_action });
        pClients.push({ client_code: cc, status: st.status });
        if (st.status === STATUS.DISPUTED) worst = STATUS.DISPUTED;
        else if (st.status === STATUS.PENDING && worst !== STATUS.DISPUTED) worst = STATUS.PENDING;
      });
      var rem = rr.reminders[pc] || {}, lastRem = '';
      Object.keys(rem).forEach(function (k) { var t = isoOf_(rem[k].created_at); if (t > lastRem) lastRem = t; });
      persons.push({ person_code: pc, name: names[pc] || pc, status: worst, clients: pClients,
                     reminders_sent: Object.keys(rem).sort(), last_reminder_at: lastRem });
      summary.people++;
      summary[worst.toLowerCase()]++;
    });

    var clientList = Object.keys(byClient).sort().map(function (cc) {
      var ds = byClient[cc];
      var confirmed = ds.filter(function (d) { return d.status === STATUS.CONFIRMED; }).length;
      var ready = ds.length > 0 && confirmed === ds.length;
      var lk    = lockOf_(rr.sent[cc]);
      var total = round2_(ds.reduce(function (s, d) { return s + d.total_hours; }, 0));
      summary.clients++;
      if (lk.locked) summary.locked_clients++;
      else if (ready) summary.ready_clients++;
      return { client_code: cc, client_name: (clients[cc] && clients[cc].client_name) || cc,
               designers: ds, confirmed_count: confirmed, total_count: ds.length, total_hours: total,
               ready: ready, locked: lk.locked, sent_at: lk.sent_at, sent_by: lk.sent_by,
               state: lk.locked ? CLIENT_STATE.LOCKED : ready ? CLIENT_STATE.READY : CLIENT_STATE.IN_PROGRESS };
    });

    return { period_id: periodId, period_closed: isPeriodClosed(periodId),
             clients: clientList, persons: persons, summary: summary };
  }

  /** True only if the client has hours this period and every person on them is CONFIRMED. */
  function isClientReady(clientCode, periodId) {
    var cc = String(clientCode || '').trim().toUpperCase();
    var c  = getConfirmationStatus(periodId).clients.filter(function (x) { return x.client_code === cc; })[0];
    return !!(c && c.ready);
  }

  /** client_codes where every person has CONFIRMED and that are not yet marked sent (LOCKED). */
  function getAllReadyClients(periodId) {
    return getConfirmationStatus(periodId).clients
      .filter(function (c) { return c.state === CLIENT_STATE.READY; })
      .map(function (c) { return c.client_code; });
  }

  /**
   * People who still owe a confirmation: status PENDING on ≥1 client that is
   * NOT locked (already sent to the client — nagging is pointless). Includes
   * confirmations invalidated by changed hours. DISPUTED people are
   * excluded — they acted; a dispute needs HR follow-up, not a reminder.
   * Each entry carries pending_hours and reminders_sent (stages).
   */
  function getPendingConfirmations(periodId) {
    var st = getConfirmationStatus(periodId);
    var locked = {}, hours = {};
    st.clients.forEach(function (c) {
      if (c.locked) locked[c.client_code] = true;
      c.designers.forEach(function (d) { hours[d.person_code + '\x00' + c.client_code] = d.total_hours; });
    });
    return st.persons
      .map(function (p) {
        var open = p.clients.filter(function (c) { return c.status === STATUS.PENDING && !locked[c.client_code]; })
                            .map(function (c) { return c.client_code; });
        var hrs = round2_(open.reduce(function (s, cc) { return s + (hours[p.person_code + '\x00' + cc] || 0); }, 0));
        return { person_code: p.person_code, name: p.name, clients: open, pending_hours: hrs,
                 reminders_sent: p.reminders_sent, last_reminder_at: p.last_reminder_at };
      })
      .filter(function (p) { return p.clients.length > 0; });
  }

  /**
   * Checks a confirm/dispute submission against today's lines. Called by
   * TimesheetConfirmationHandler before writing (Rule A4). The payload must
   * carry the total_hours and entries_hash the person SAW — the queue runs
   * minutes after the click, so a change in between rejects the submission.
   * @param {{ person_code, period_id, client_code, action, total_hours, entries_hash, dispute_notes }} sub
   * @param {Date=} now
   * @returns {{ valid: boolean, errors: string[], current: ({total:number, hash:string}|null) }}
   */
  function validateSubmission(sub, now) {
    var errors = [];
    sub = sub || {};
    var periodId = String(sub.period_id || '').trim();
    if (!PERIOD_RE.test(periodId)) {
      return { valid: false, errors: ['period_id must be YYYY-MMA or YYYY-MMB'], current: null };
    }
    if (!isPeriodClosed(periodId, now)) errors.push('Period ' + periodId + ' has not closed yet');

    var action = String(sub.action || '').trim();
    if (action !== ACTIONS.CONFIRMED && action !== ACTIONS.DISPUTED) errors.push('action must be CONFIRMED or DISPUTED');
    if (action === ACTIONS.DISPUTED && !String(sub.dispute_notes || '').trim()) errors.push('dispute_notes are required to dispute');

    var pc = String(sub.person_code || '').trim().toUpperCase();
    var cc = String(sub.client_code || '').trim().toUpperCase();
    if (!pc) errors.push('person_code is required');
    if (!cc) errors.push('client_code is required');

    var current = null;
    if (pc && cc) {
      var b = (buildIndex_(periodId)[pc] || {})[cc];
      if (!b) {
        errors.push('No hours for ' + pc + ' on ' + cc + ' in ' + periodId);
      } else {
        current = { total: b.total, hash: b.hash };
        if (round2_(sub.total_hours) !== b.total || String(sub.entries_hash || '') !== b.hash) {
          errors.push('HOURS_CHANGED: hours for ' + cc + ' changed since the page was loaded — reload and review again');
        }
      }
    }
    return { valid: errors.length === 0, errors: errors, current: current };
  }

  /** Latest confirmation row for one person + period + client, or null. */
  function getLatestConfirmation(personCode, periodId, clientCode) {
    periodId = requirePeriod_(periodId);
    var key = String(personCode || '').trim().toUpperCase() + '\x00' + String(clientCode || '').trim().toUpperCase();
    return readRows_(periodId).latest[key] || null;
  }

  /** { PERSON → { stage → latest REMINDER_SENT row } } for the period. */
  function getRemindersSent(periodId) {
    return readRows_(requirePeriod_(periodId)).reminders;
  }

  /** The client's SENT_TO_CLIENT (lock) row for the period, or null. */
  function getClientLock(clientCode, periodId) {
    periodId = requirePeriod_(periodId);
    return readRows_(periodId).sent[String(clientCode || '').trim().toUpperCase()] || null;
  }

  /**
   * Checks a "Mark as Sent" request. HR may send before everyone confirms
   * (CTO 2026-12-09) — so readiness is reported, not required.
   * @returns {{ valid, errors, total_hours, ready, already_locked }}
   */
  function validateMarkSent(periodId, clientCode, now) {
    var errors = [];
    var p  = String(periodId || '').trim();
    var cc = String(clientCode || '').trim().toUpperCase();
    if (!PERIOD_RE.test(p)) return { valid: false, errors: ['period_id must be YYYY-MMA or YYYY-MMB'] };
    if (!cc) errors.push('client_code is required');
    if (!isPeriodClosed(p, now)) errors.push('Period ' + p + ' has not closed yet');
    var c = getConfirmationStatus(p).clients.filter(function (x) { return x.client_code === cc; })[0];
    if (cc && !c) errors.push('No hours for ' + cc + ' in ' + p);
    return { valid: errors.length === 0, errors: errors,
             total_hours: c ? c.total_hours : 0, ready: !!(c && c.ready), already_locked: !!(c && c.locked) };
  }

  return {
    ACTIONS:                 ACTIONS,
    STATUS:                  STATUS,
    CLIENT_STATE:            CLIENT_STATE,
    getDefaultPeriod:        getDefaultPeriod,
    getRecentPeriods:        getRecentPeriods,
    getClientLock:           getClientLock,
    getRemindersSent:        getRemindersSent,
    validateMarkSent:        validateMarkSent,
    partitionOf:             partitionOf,
    hashLines:               hashLines,
    isPeriodClosed:          isPeriodClosed,
    getDesignerTimesheet:    getDesignerTimesheet,
    getConfirmationStatus:   getConfirmationStatus,
    isClientReady:           isClientReady,
    getAllReadyClients:      getAllReadyClients,
    getPendingConfirmations: getPendingConfirmations,
    validateSubmission:      validateSubmission,
    getLatestConfirmation:   getLatestConfirmation
  };

}());
