# Backlog — BLC Nexus

## 🚀 CTO Roadmap — January 2027 Go-Live (Added 2026-12-09)

### PRIORITY 1 — Billing Reconciliation & Timesheet Confirmation (Target: Jan 1)
- [ ] **Individual timesheet generation** — At period close, auto-generate per-designer timesheets (job #, client, product, hours, date)
- [ ] **Designer confirmation flow** — Portal notification with timesheet; designer reviews and confirms (approve/dispute with notes)
- [ ] **Confirmation tracker** — Dashboard: confirmed vs pending, auto-reminders at day 3 and day 5
- [ ] **Final aggregation** — Once all designers confirm → consolidated timesheet rolls up to HR with "ready to send" flag
- [ ] **Client-ready export** — Formatted timesheet emailed to HR for client delivery
- Building blocks exist: `ClientTimesheetEngine.gs`, `FACT_WORK_LOGS`. Need: confirmation workflow + portal pages.

### PRIORITY 2 — Payroll / Paystubs with Approval (Target: Jan 15)
- [ ] **Base hours from confirmed timesheets** — Links to Priority 1 output
- [ ] **Supplemental hours input** — TL/supervisor submits training, admin hours via portal with category
- [ ] **CEO + HR dual approval gate** — Either can approve (covers CEO travel); copy to both
- [ ] **Paystub generation** — Auto-calculates: base pay + supplemental + deductions
- [ ] **Payroll lock** — Once approved, period sealed; amendment events only
- Building blocks exist: `PayrollEngine.gs`. Need: approval workflow + supplemental hours input.

### PRIORITY 3 — SOP Module / QC Transformation (Target: Feb — phased)
- [ ] **Phase A — SOP Repository & Linking** — Storage per client × product; structured checklists (not just PDFs); SOP versioning with effective dates
- [ ] **Phase B — Designer Pre-QC Submission** — When designer clicks "Submit to QC," portal auto-loads matching SOP checklist; designer checks each item; responses stored in `FACT_SOP_COMPLIANCE`
- [ ] **Phase C — QC/TL Review with SOP** — TL gets same SOP checklist + designer's responses; marks PASS/FAIL per point with notes; stored in `FACT_SOP_COMPLIANCE`
- [ ] **Phase D — Client Error Escalation & RCA** — Client-facing error report form; auto-links to job + designer's SOP checklist + TL's QC checklist; RCA dashboard (failing SOP points, designers, products)
- [ ] **Phase E — SOP Authoring** — Admin portal to create/edit SOPs from client inputs; template builder; version control with approval workflow
- Separate SOP per product per client. Error tracking enables root cause analysis.

### PRIORITY 4 — Quarterly Bonus Automation (Target: Mar, before Q1 2027 close)
- [ ] **Auto-email clients** — Rating request 15 days before quarter end
- [ ] **Auto-reminders** — Day 7 and day 3 if not received, CC to HR
- [ ] **TL/Manager rating requests** — Same 15-day window
- [ ] **Auto-calculate quarterly bonus** — Once all ratings in, per existing formula
- [ ] **Annual bonus calculation** — Weighted average of 4 quarters, report to HR + CEO
- Building blocks exist: `ClientFeedback.gs`, rating system. Need: automation + annual calc.

### PRIORITY 5 — Competition Dashboard (Target: Mar)
- [ ] **Leaderboard** — Hours logged, error rates (from SOP module), overall score
- [ ] **Per-quarter + cumulative average** — Rankings by individual, team, client account
- Data sources: `FACT_WORK_LOGS` (hours), `FACT_SOP_COMPLIANCE` (errors), quarterly ratings

### PRIORITY 6 — Free Cash Flow Dashboard (Target: Apr)
- [ ] **Monthly FCF view** — Revenue in (billing) minus payouts (payroll), month-on-month trend
- [ ] **Forecasting** — Based on current team size × average billing rates
- [ ] **Link to Xero** — Once Priority 7 is live

### PRIORITY 7 — Xero Bookkeeping Integration (Target: Apr–May)
- [ ] **New module `src/14-accounting/`** — Separate module per architecture rules
- [ ] **Invoice sync** — BLC invoices → Xero
- [ ] **Payroll sync** — Payroll expenses → Xero
- [ ] **Bank reconciliation automation**
- Significant integration — needs its own design phase.

### PRIORITY 8 — Training Hub (Target: Q2 2027)
- [ ] **Client-specific training repository** — Videos, docs, PDFs per client
- [ ] **Usage tracking** — Who accessed what, time spent
- [ ] **Completion tracking** — Onboarding checklists per designer
- [ ] **Future: tie training completion to SOP compliance scores**

---

## January Go-Live Timeline

| Week | Milestone |
|------|-----------|
| Dec 9–13 | Finalize billing reconciliation design; start building designer timesheet confirmation portal page |
| Dec 16–20 | Complete billing confirmation workflow E2E; begin payroll approval workflow; UAT with 2–3 designers |
| Dec 23–Jan 3 | Bug fixes from UAT; internal documentation / SOPs for portal usage |
| Jan 6–10 | Soft launch: parallel run (automated + manual); reconcile any gaps |
| Jan 15 | First payroll cycle using new system (with manual verification) |
| Feb | SOP module Phase A+B rollout |
| Mar | Quarterly bonus automation; competition dashboard |
| Apr–May | FCF dashboard; Xero integration |
| Q2 2027 | Training hub |

**Key principle:** Parallel-run for 1 month — run new system alongside manual process for January to catch discrepancies before going fully automated.

---

## Pending (Operational)
- [ ] **Extend the new onboarding email to bulk staff import too** — `StaffOnboardingMailer.gs` (shipped 2026-08-06, PR #17) auto-sends the single-onboard flow (`onboardStaff()`'s `isNew` branch) but was deliberately NOT wired into `bulkOnboardStaff()`/`onboardStaffRow_()` — risks Gmail's 100/day quota on a large import, and wasn't part of the original request. Original 2026-07-27 backlog item (below, now otherwise resolved) explicitly called for both flows. *Deferred 2026-08-06.*
- [ ] **Data hygiene: normalize FACT_WORK_LOGS period_id from migration** — migrated rows have `period_id` stored as a Date object (e.g. `Mon Jun 01 2026 00:00:00 GMT-0600`) instead of the `YYYY-MM` string partition key. Doesn't affect current queries (filtered by `work_date`), but will break any future code that queries by `period_id` directly. Write a one-time normalizer to rewrite all malformed `period_id` values to `YYYY-MM` string format. *Identified 2026-06-29 during PBG designer hours audit.*
- [ ] **Leader Dashboard: TL-grouped team hours** — break flat Team Hours table into per-TL sections (e.g. "SVN's team: X hrs"). Currently all staff shown in one flat list sorted by total hours. *Requested 2026-05-07* — **Note: A2 (2026-06-22) now scopes TEAM_LEAD to own team only; this feature is about UI grouping for CEO/PM view, still pending.**
- [ ] **Phase B security roadmap** — B1: fix rating portal functions to use PortalAuth.resolveEmail (currently Session.getActiveUser); B3: tighten QC scope (currently sees all jobs on shared accounts via buildTeamCodes_, should restrict to own allocated/reviewed jobs); B4: audit staffNameMap visibility (full staff directory sent to every authenticated user on every portal load). *Identified 2026-06-22 — awaiting Raj approval to proceed.*
- [ ] **Job-start RBAC** — Restrict who can start a job: SELF (assigned designer only), TL (team lead for their team), PM+CEO (any job). Currently any authenticated user can start any job. *Added 2026-12-09.*
- [ ] **19 orphaned job numbers** — Awaiting Raj review/decision. *Identified sprint Dec 2026.*
- [ ] **Policy for non-job admin hours** — Need CTO decision on how to handle training/admin time in work logs. *Identified sprint Dec 2026.*
- [ ] **Q1 bonus letters** — 16 letters, ₹72,231 total. Awaiting Raj review. *Identified sprint Dec 2026.*
- [ ] **DBG has no TL assigned** — Needs resolution. *Identified sprint Dec 2026.*
- [ ] **TestRunner.gs:1348 payroll test period** — Hardcoded to '2026-04', needs fix to dynamic. *Identified sprint Dec 2026.*
- [ ] **Testing cleanup** — Work-log correction test still seeds staff with wlcdesigner@, tlmember@ and testpm@blclotus.com addresses (deferred). *Identified sprint Dec 2026.*
- [ ] **6 open bugs** — Tracked separately. *Sprint Dec 2026.*
- [x] **CEO Daily Briefing** — `CEODailyBriefing.run()` + daily trigger (8 AM CST Mon–Sat) + portal "Send Daily Briefing" button. Covers: job pipeline by state, QC backlog, hours not logged today, billing pipeline, dead letter health. *Completed 2026-06-09*
- [x] **Auto-send personal portal link on staff onboarding (single-onboard flow)** — `StaffOnboardingMailer.gs` sends role-appropriate instructions + the new hire's real personal portal link automatically on `onboardStaff()`'s `isNew` branch. Bulk-import flow still pending, see above. *Completed 2026-08-06, PR #17.*

---

## Completed
- [x] **Processing queue cleanup** — 184 test-harness entries cleared (43 dead-letter + 141 FAILED). *Completed 2026-12-09.*
- [x] **PM rating scope fix** — PMs now see ALL active designers/QC/reviewers regardless of pm_code (commit 73968ee). *Completed 2026-12-09.*
- [x] **Pabitra Gosh (PBG) offboarding** — End-dated 2026-10-31, Priyanka (PRS) reassigned to Deb Sen (DBS), PBG deactivated (commit 6defd8a). *Completed 2026-12-09.*
- [x] Security hardening sprint (Phase A) — A1–A7: payroll/bonus amounts CEO-only, client rates CEO-only, staff pay rates CEO-only, TEAM_LEAD team_hours scoped to own team, ADMIN team_hours empty, RBAC gates added to portal_getQCReviewers and portal_processQueue. Commit ce77350, deployed to PROD 2026-06-22.
- [x] Job search bar — live search across all job tiers for all roles; filters by job number, client, product, status, assignee. *Completed 2026-06-19*
- [x] My Hours sort — entries sorted latest-first with readable date format (e.g. "19 Jun 2026"). *Completed 2026-06-19*
- [x] Hold/Resume permission gate — `canHold`/`canResume` perms added to `buildPerms_()`; buttons now hidden for DESIGNER role. *Completed 2026-06-19*
- [x] StaleJobVoidEngine — voided 19 stale migration artefact jobs from VW_JOB_CURRENT_STATE. *Completed 2026-06-19*
- [x] Job 260337 duplicate fix — `Job260337DuplicateFixer.gs` voids the duplicate VW row (Sarty's V3 re-entry) using compound `created_at` key, preserving the V2 migration row. *Completed 2026-06-20*
- [x] Security: untrack `.clasp.prod.json` / `.clasp.json` from git; scrubbed from all history via `git-filter-repo`; `npm run push:prod` / `push:dev` scripts added. *Completed 2026-06-22*
- [x] Staff onboarding: DIM_STAFF_ROSTER, DIM_STAFF_BANKING, DIM_STAFF_CONTRACTS, contract generation
- [x] Bulk staff import: STG_STAFF_IMPORT staging sheet + portal "Bulk Import from Sheet"
- [x] Leader Dashboard: team hours + payroll status per period (CEO/PM/TL)
- [x] Payroll run + bonus run (separate operations), paystub confirmation, CEO approval
- [x] Client feedback system: Google Form, qualitative questions, email send, onFormSubmit trigger, FACT_CLIENT_FEEDBACK
- [x] TL/PM/CEO performance rating portal + FACT_PERFORMANCE_RATINGS
- [x] Quarterly bonus engine: client(30%) + error rate(40%) + ratings(30%) × INR 25 × design hours → FACT_QUARTERLY_BONUS
- [x] sendRatingRequests: emails TL/PM/CEO a rating portal link per quarter
- [x] CEO Preview As: view portal and rating page as any staff member
- [x] SBS sheet intake: SheetAdapter + STG_INTAKE_SBS + DIM_CLIENT_INTAKE_CONFIG
- [x] Annual bonus: sum Q1–Q4 scores over full Jan–Dec period, paid in December — fully complete, 5 staff written, idempotency verified
- [x] EventReplayEngine (VW rebuild from FACT events) — fully complete, 51 jobs replayed, idempotency verified
- [x] MART refresh / Looker Studio reporting layer — ReportingEngine, 4 MARTs, nightly trigger, portal button, idempotency verified
