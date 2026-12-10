// ============================================================
// TimesheetConfirmationNotifier.gs — BLC Nexus T11 Reporting
// src/11-reporting/TimesheetConfirmationNotifier.gs
//
// LOAD ORDER: T11, after TimesheetConfirmationEngine.gs.
// DEPENDENCIES: Config (T0), Identifiers (T0), DAL (T1), RBAC (T2),
//               Logger, HealthMonitor (T3), PortalAuth (T2),
//               ClientTimesheetEngine, TimesheetConfirmationEngine (T11)
//
// Priority 1 step 7 (2026-12-10) — designer emails for timesheet
// confirmation. Day 1 = the first day after the period ends (the 16th for
// an A half, the 1st for a B half), in the script time zone (America/Regina)
// — the same clock the portal uses to decide a period has closed.
//
//   CLOSE (day 1+)  "Your timesheet for <period> is ready for review"
//   DAY3  (day 3+)  "Reminder: … has not been confirmed yet"
//   DAY5  (day 5+)  "URGENT: … must be confirmed today"
//   MANUAL          CEO/HR "Send reminder" from the tracker (no dedupe)
//
// Who: getPendingConfirmations() — PENDING on ≥1 client not yet sent to the
// client (LOCKED); disputed people are skipped (HR follows up). Leavers /
// people with no current roster row are skipped (HR confirms on behalf).
//
// Each scheduled run sends only the highest stage that is due, once per
// person (a missed day-3 run is caught up on day 4; if day 5 is already due,
// only the urgent one goes). Sends are recorded as REMINDER_SENT rows in
// FACT_TIMESHEET_CONFIRMATIONS (dispute_notes = stage) — the dedupe and the
// audit trail; Script Properties are deliberately not used (store filled up
// 2026-11). DEV never emails staff: it logs, or sends to a test address
// with a plain (token-free) portal URL and records nothing.
//
// Entry points: runTimesheetConfirmationNotifications() (daily trigger),
// runTestTimesheetConfirmationNotifications(testEmail) (dry run / DEV test).
// Trigger install: TimesheetConfirmationTriggers.gs (step 9).
// ============================================================

var TimesheetConfirmationNotifier = (function () {

  var MODULE = 'TimesheetConfirmationNotifier';
  var STAGES = { CLOSE: 'CLOSE', DAY3: 'DAY3', DAY5: 'DAY5', MANUAL: 'MANUAL' };
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
                'August', 'September', 'October', 'November', 'December'];

  // ── timing ───────────────────────────────────────────────

  /** 1 on the first day after the period ends; ≤ 0 while it is still open. */
  function daysSinceClose(periodId, now) {
    var p = ClientTimesheetEngine.parsePeriod_(periodId);
    var dayAfter = new Date(p.toDate.getFullYear(), p.toDate.getMonth(), p.toDate.getDate() + 1);
    var d = now || new Date();
    var today = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    return Math.round((today - dayAfter) / 86400000) + 1;
  }

  /** Highest stage due on a given day-since-close, or '' if none. */
  function dueStage(day) {
    if (day >= 5) return STAGES.DAY5;
    if (day >= 3) return STAGES.DAY3;
    if (day >= 1) return STAGES.CLOSE;
    return '';
  }

  function periodLabel(periodId) {
    var p = ClientTimesheetEngine.parsePeriod_(periodId);
    return MONTHS[p.fromDate.getMonth()] + ' ' + p.fromDate.getDate() + '–' + p.toDate.getDate() + ', ' + p.fromDate.getFullYear();
  }

  // ── contacts ─────────────────────────────────────────────

  // person_code → { name, email } for people with a CURRENT active roster row.
  function loadContacts_(now) {
    var today = Utilities.formatDate(now || new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
    var map = {};
    (DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: MODULE }) || []).forEach(function (r) {
      var pc = String(r.person_code || '').trim().toUpperCase();
      if (!pc || String(r.active).toUpperCase() !== 'TRUE') return;
      var to = r.effective_to instanceof Date
        ? Utilities.formatDate(r.effective_to, Session.getScriptTimeZone(), 'yyyy-MM-dd')
        : String(r.effective_to || '').trim();
      if (to && to < today) return;
      var email = String(r.email || '').trim();
      if (email.indexOf('@') === -1) return;
      map[pc] = { name: String(r.name || pc), email: email };
    });
    return map;
  }

  // ── email ────────────────────────────────────────────────

  function esc_(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /**
   * @param {string} stage   STAGES value
   * @param {{name:string}} who
   * @param {string} label   period label
   * @param {Array<{client_name:string, hours:number}>} clients  pending clients
   * @param {string} link    portal URL ('' if unavailable)
   * @returns {{ subject: string, htmlBody: string }}
   */
  function buildEmail(stage, who, label, clients, link) {
    var subject, lead;
    if (stage === STAGES.CLOSE) {
      subject = '[BLC] Your timesheet for ' + label + ' is ready for review';
      lead = 'Your timesheet for <strong>' + esc_(label) + '</strong> is ready for review. ' +
             'Please check your hours and confirm them in the portal — or dispute anything that is wrong.';
    } else if (stage === STAGES.DAY5) {
      subject = '[BLC] URGENT: Your timesheet for ' + label + ' must be confirmed today';
      lead = '<strong>Your timesheet for ' + esc_(label) + ' must be confirmed today.</strong> ' +
             'Client timesheets go out once everyone has confirmed.';
    } else {
      subject = '[BLC] Reminder: Your timesheet for ' + label + ' has not been confirmed yet';
      lead = 'Reminder: your timesheet for <strong>' + esc_(label) + '</strong> has not been confirmed yet.';
    }
    var rows = clients.map(function (c) {
      return '<tr><td style="padding:4px 12px 4px 0">' + esc_(c.client_name) + '</td>' +
             '<td style="padding:4px 0;text-align:right">' + esc_(c.hours) + ' hrs</td></tr>';
    }).join('');
    var html = [
      '<div style="font-family:Arial,sans-serif;font-size:14px;color:#1e293b">',
      '<p>Hi ' + esc_(who.name) + ',</p>',
      '<p>' + lead + '</p>',
      '<table style="border-collapse:collapse;margin:8px 0">' + rows + '</table>',
      link
        ? '<p><a href="' + esc_(link) + '" style="display:inline-block;padding:10px 20px;background:#2d6a9f;color:#fff;' +
          'text-decoration:none;border-radius:4px">Open Confirm My Hours</a></p>' +
          '<p style="font-size:12px;color:#64748b">This link is personal to you — do not forward it.</p>'
        : '<p>Open your BLC portal link and go to <strong>Confirm My Hours</strong>.</p>',
      '<p style="font-size:12px;color:#64748b">Automated message from BLC Nexus.</p>',
      '</div>'
    ].join('\n');
    return { subject: subject, htmlBody: html };
  }

  // ── send ─────────────────────────────────────────────────

  /**
   * Sends one stage to the given pending people. DEV: log only, or send to
   * testEmail with a token-free URL; never records. PROD: personal link,
   * one REMINDER_SENT row per successful send (batched).
   * @returns {{ stage, period_id, sent:string[], skipped_no_contact:string[], errors:string[], dev_logged:string[], partial:boolean }}
   */
  function send_(periodId, stage, pending, opts) {
    opts = opts || {};
    var dev = Config.isDev();
    var res = { stage: stage, period_id: periodId, sent: [], skipped_no_contact: [], errors: [], dev_logged: [], partial: false };
    if (!pending.length) return res;

    var contacts = loadContacts_(opts.now);
    var clientNames = ClientTimesheetEngine.loadClientMap_();
    var hoursBy = {};
    TimesheetConfirmationEngine.getConfirmationStatus(periodId).clients.forEach(function (c) {
      c.designers.forEach(function (d) { hoursBy[d.person_code + '\x00' + c.client_code] = d.total_hours; });
    });
    var label = periodLabel(periodId);
    var base = PropertiesService.getScriptProperties().getProperty('PORTAL_BASE_URL') || '';
    var rows = [], now = new Date().toISOString();

    for (var i = 0; i < pending.length; i++) {
      if (i > 0 && i % 20 === 0 && HealthMonitor.isApproachingLimit()) {
        Logger.warn('TS_CONFIRM_NOTIFY_QUOTA_CUTOFF', { module: MODULE, processed: i, total: pending.length });
        res.partial = true;
        break;
      }
      var p = pending[i], who = contacts[p.person_code];
      if (!who) { res.skipped_no_contact.push(p.person_code); continue; }
      var clients = p.clients.map(function (cc) {
        return { client_name: (clientNames[cc] && clientNames[cc].client_name) || cc, hours: hoursBy[p.person_code + '\x00' + cc] || 0 };
      });

      if (dev && !opts.testEmail) {
        console.log('[' + MODULE + '] DEV — would send ' + stage + ' to ' + p.person_code + ' (' + who.email + ')');
        res.dev_logged.push(p.person_code);
        continue;
      }
      var link = '';
      if (!opts.testEmail) {
        try { link = PortalAuth.buildPersonalLink(p.person_code); } catch (e) { link = ''; }
      } else {
        link = base;   // test sends never carry someone else's personal token
      }
      var mail = buildEmail(stage, who, label, clients, link);
      // Daily email quota (100 recipients on a consumer account, 1500 on
      // Workspace). Stop cleanly: unsent people are not recorded, so the
      // next daily run picks them up.
      if (typeof MailApp.getRemainingDailyQuota === 'function' && MailApp.getRemainingDailyQuota() < 1) {
        Logger.warn('TS_CONFIRM_NOTIFY_MAIL_QUOTA', { module: MODULE, stage: stage, sent: res.sent.length, remaining: pending.length - i });
        res.partial = true;
        break;
      }
      try {
        MailApp.sendEmail({ to: opts.testEmail || who.email,
                            subject: (opts.testEmail ? '[TEST ' + p.person_code + '] ' : '') + mail.subject,
                            htmlBody: mail.htmlBody, name: 'BLC Nexus' });
        res.sent.push(p.person_code);
        if (!opts.testEmail && !dev) {
          rows.push({ event_id: Identifiers.generateId(), period_id: periodId, person_code: p.person_code, client_code: '',
                      action: TimesheetConfirmationEngine.ACTIONS.REMINDER_SENT, total_hours: p.pending_hours,
                      entries_hash: '', dispute_notes: stage, created_at: now,
                      created_by: String(opts.actorCode || 'SYSTEM').toUpperCase(), actor_role: opts.actorRole || 'SYSTEM',
                      confirmed_on_behalf: 'FALSE', idempotency_key: 'TS_REMINDER_' + periodId + '_' + stage + '_' + p.person_code + '_' + now });
        }
      } catch (e) {
        res.errors.push(p.person_code + ': ' + e.message);
        Logger.error('TS_CONFIRM_NOTIFY_SEND_FAIL', { module: MODULE, person_code: p.person_code, stage: stage, error: e.message });
      }
    }

    if (rows.length) {
      var partition = TimesheetConfirmationEngine.partitionOf(periodId);
      DAL.ensurePartition(Config.TABLES.FACT_TIMESHEET_CONFIRMATIONS, partition, MODULE);
      DAL.appendRows(Config.TABLES.FACT_TIMESHEET_CONFIRMATIONS, rows, { callerModule: MODULE, periodId: partition });
    }
    Logger.info('TS_CONFIRM_NOTIFY_DONE', { module: MODULE, period_id: periodId, stage: stage, sent: res.sent.length,
      skipped_no_contact: res.skipped_no_contact.join(','), errors: res.errors.length, dev_logged: res.dev_logged.length,
      test_email: !!opts.testEmail });
    return res;
  }

  /**
   * Daily run: most recent closed period, highest due stage, once per person.
   * @param {{ now?: Date, testEmail?: string }} [opts]
   */
  function runScheduled(opts) {
    opts = opts || {};
    var periodId = TimesheetConfirmationEngine.getDefaultPeriod(opts.now);
    var day   = daysSinceClose(periodId, opts.now);
    var stage = dueStage(day);
    if (!stage) return { stage: '', period_id: periodId, day: day, sent: [] };
    var pending = TimesheetConfirmationEngine.getPendingConfirmations(periodId).filter(function (p) {
      return (p.reminders_sent || []).indexOf(stage) === -1;
    });
    var res = send_(periodId, stage, pending, opts);
    res.day = day;
    return res;
  }

  /**
   * CEO/HR "Send reminder" from the tracker. personCode blank = all pending.
   * Not deduped (an explicit click), but recorded.
   */
  function sendManual(actor, periodId, personCode) {
    RBAC.enforcePermission(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);
    RBAC.enforceFinancialAccess(actor, RBAC.ACTIONS.TIMESHEET_GENERATE);
    var pc = String(personCode || '').trim().toUpperCase();
    var pending = TimesheetConfirmationEngine.getPendingConfirmations(periodId).filter(function (p) {
      return !pc || p.person_code === pc;
    });
    return send_(periodId, STAGES.MANUAL, pending,
                 { actorCode: actor.personCode, actorRole: actor.role });
  }

  return {
    STAGES:          STAGES,
    daysSinceClose:  daysSinceClose,
    dueStage:        dueStage,
    periodLabel:     periodLabel,
    buildEmail:      buildEmail,
    runScheduled:    runScheduled,
    sendManual:      sendManual
  };

}());

/** Daily trigger handler (installed by runInstallTimesheetConfirmationTrigger). */
function runTimesheetConfirmationNotifications() {
  try {
    var r = TimesheetConfirmationNotifier.runScheduled();
    console.log('Timesheet confirmation notifications: ' + JSON.stringify(r));
    return r;
  } catch (e) {
    Logger.error('TS_CONFIRM_NOTIFY_FATAL', { module: 'TimesheetConfirmationNotifier', error: e.message });
    throw e;
  }
}

/**
 * DEV/test: runs today's scheduled logic. With testEmail, every email goes
 * to that one address (token-free link) and nothing is recorded; without,
 * DEV only logs who would get what. Refuses to run in PROD.
 * @param {string} [testEmail]
 */
function runTestTimesheetConfirmationNotifications(testEmail) {
  if (!Config.isDev()) throw new Error('Test run is DEV-only. In PROD the daily trigger sends for real.');
  var r = TimesheetConfirmationNotifier.runScheduled({ testEmail: testEmail || '' });
  console.log(JSON.stringify(r, null, 2));
  return r;
}
