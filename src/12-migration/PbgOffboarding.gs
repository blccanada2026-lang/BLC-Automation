// ============================================================
// PbgOffboarding.gs — BLC Nexus T12 Migration (one-off, 2026-12-09)
// src/12-migration/PbgOffboarding.gs
//
// Pabitra Gosh (PBG, TEAM_LEAD) has left. Decisions (Raj, 2026-12-09):
//   - PBG last day 2026-10-31 (last logged work 2026-10-23).
//   - Priyanka S (PRS), his only active report, moves to Deb Sen (DBS)
//     from 2026-11-01. Her October stays under PBG (his TL bonus for it).
//   - TWO steps, because October payroll has not run yet and
//     PayrollEngine skips active=FALSE staff entirely:
//       Step 1 (now):                PRS -> DBS, PBG effective_to 2026-10-31,
//                                    PBG stays active=TRUE. Removes him
//                                    from every ratings list.
//       Step 2 (after Oct payroll):  PBG active=FALSE (blocks his login).
//
// Writes only DIM_STAFF_ROSTER, only via StaffOnboarding.changeSupervisor /
// endStaff / deactivateStaff (SCD-2 + guards + idempotency). Verifies the
// expected pre-state first and writes nothing if it has drifted.
//
// HOW TO RUN (PROD Apps Script editor, as CEO/Admin):
//   runPbgOffboarding()             — DRY RUN. Prints state + plan. No writes.
//   runPbgOffboarding_Step1_LIVE()  — PRS -> DBS, end PBG on 2026-10-31.
//   runPbgOffboarding_Step2_LIVE()  — PBG active=FALSE. ONLY after October payroll.
// ============================================================

var PBGO_LAST_DAY_  = '2026-10-31';
var PBGO_MOVE_FROM_ = '2026-11-01';
var PBGO_NEW_TL_    = 'DBS';

function pbgoState_() {
  var rows = DAL.readAll(Config.TABLES.DIM_STAFF_ROSTER, { callerModule: 'StaffOnboarding' }) || [];
  function of(code) { return rows.filter(function (r) { return String(r.person_code || '').trim() === code; }); }
  function isOpen(r) { return !String(r.effective_to || '').trim(); }
  function show(r) {
    return r.person_code + ' role=' + r.role + ' sup=' + r.supervisor_code + ' active=' + r.active +
           ' from=' + r.effective_from + ' to=' + (r.effective_to || '(open)');
  }
  return { pbg: of('PBG'), prs: of('PRS'), dbs: of(PBGO_NEW_TL_), isOpen: isOpen, show: show };
}

function runPbgOffboarding() {
  var s = pbgoState_();
  console.log('=== PBG offboarding — DRY RUN (no writes) ===');
  s.pbg.concat(s.prs).forEach(function (r) { console.log('  ' + s.show(r)); });
  var pbgOpen = s.pbg.filter(s.isOpen), prsOpen = s.prs.filter(s.isOpen);
  var dbsOpen = s.dbs.filter(s.isOpen)[0];
  console.log('Plan step 1: PRS supervisor ' + (prsOpen[0] ? prsOpen[0].supervisor_code : '?') + ' -> ' +
              PBGO_NEW_TL_ + ' from ' + PBGO_MOVE_FROM_ + '; PBG effective_to ' + PBGO_LAST_DAY_ + ' (active stays TRUE).');
  console.log('Plan step 2 (after October payroll): PBG active=FALSE.');
  console.log('Checks: PBG open rows=' + pbgOpen.length + ' (expect 1 TEAM_LEAD, or 0 if step 1 done); ' +
              'PRS open sup=' + (prsOpen[0] ? prsOpen[0].supervisor_code : 'none') + ' (expect PBG, or DBS if done); ' +
              'DBS open role=' + (dbsOpen ? dbsOpen.role : 'none') + ' (expect TEAM_LEAD).');
  return { pbgOpen: pbgOpen.length, prsSupervisor: prsOpen[0] ? prsOpen[0].supervisor_code : '' };
}

function runPbgOffboarding_Step1_LIVE() {
  var email = Session.getActiveUser().getEmail();
  var s = pbgoState_();
  var pbgOpen = s.pbg.filter(s.isOpen), prsOpen = s.prs.filter(s.isOpen);
  var dbsOpen = s.dbs.filter(s.isOpen)[0];
  if (!dbsOpen || String(dbsOpen.role).toUpperCase() !== 'TEAM_LEAD') {
    throw new Error('PbgOffboarding: DBS has no open TEAM_LEAD row — aborting, nothing written.');
  }
  var prsDone = prsOpen.length === 1 && String(prsOpen[0].supervisor_code).trim() === PBGO_NEW_TL_;
  if (!prsDone && !(prsOpen.length === 1 && String(prsOpen[0].supervisor_code).trim() === 'PBG')) {
    throw new Error('PbgOffboarding: PRS pre-state unexpected (open rows=' + prsOpen.length +
                    ') — aborting, nothing written. Run the dry run.');
  }
  if (pbgOpen.length > 1 || (pbgOpen.length === 1 && String(pbgOpen[0].role).toUpperCase() !== 'TEAM_LEAD')) {
    throw new Error('PbgOffboarding: PBG pre-state unexpected — aborting, nothing written. Run the dry run.');
  }

  var r1 = StaffOnboarding.changeSupervisor(email, 'PRS', PBGO_NEW_TL_, PBGO_MOVE_FROM_);
  console.log('PRS -> ' + PBGO_NEW_TL_ + ': ' + JSON.stringify(r1));
  var r2 = StaffOnboarding.endStaff(email, 'PBG', PBGO_LAST_DAY_);
  console.log('PBG end ' + PBGO_LAST_DAY_ + ': ' + JSON.stringify(r2));
  runPbgOffboarding();
  return { prs: r1, pbg: r2 };
}

function runPbgOffboarding_Step2_LIVE() {
  var email = Session.getActiveUser().getEmail();
  var r = StaffOnboarding.deactivateStaff(email, 'PBG');
  console.log('PBG deactivate: ' + JSON.stringify(r));
  return r;
}
