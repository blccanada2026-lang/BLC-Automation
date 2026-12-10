# Priority 2 — Payroll Automation with Supplemental Hours & Approval Gate

## Context
Priority 1 (Timesheet Confirmation) is code-complete on `feat/timesheet-confirmation`. Priority 2 builds on top of it.

The existing PayrollEngine (`src/10-payroll/PayrollEngine.gs`) already handles: base pay calculation (design + QC hours → INR), supervisor bonus (INR 25/hr), FX conversion, paystub emails, staff confirmation (`confirmPaystub` :1481), CEO approval (`approveAllPayroll` :1554), idempotency, HR summary email, and MART refresh. Portal buttons exist for Run Payroll (:445), Run Bonus (:446), Approve Payroll (:453), and Confirm My Paystub (:4552 in PortalView.html).

**What's missing** (4 pieces below).

---

## Piece 1 — Supplemental Hours Input (NEW)

### Problem
TLs currently email HR and CEO to report training, admin, and meeting hours. No portal form, no structured data, no audit trail.

### New FACT table: `FACT_SUPPLEMENTAL_HOURS`
Separate from FACT_WORK_LOGS because these aren't job-tied, have a different approval flow, and carry a billable flag.

**Schema:**
| Column | Type | Description |
|--------|------|-------------|
| event_id | string | Identifiers.generateId() |
| period_id | string | YYYY-MM |
| person_code | string | Designer/staff whose hours these are |
| category | string | TRAINING, ADMIN, MEETINGS, SPECIAL, MISC |
| hours | number | Hours worked |
| work_date | string | ISO date — when the work happened |
| client_code | string | Which client (required when billable=true, optional otherwise) |
| billable | boolean | If true, hours appear on client billing. Default false. |
| notes | string | TL's description of what the hours were for |
| status | string | PENDING_APPROVAL → APPROVED or REJECTED |
| submitted_by | string | Person code of the TL/supervisor who submitted |
| approved_by | string | Person code of CEO/HR who approved/rejected (blank until actioned) |
| approval_notes | string | Optional reason for rejection |
| created_at | string | ISO timestamp |
| actor_role | string | Role of submitter (Rule S4) |
| idempotency_key | string | Duplicate guard |

**Categories** (fixed list, enforced by validation):
- `TRAINING` — Skill development, client-specific training sessions
- `ADMIN` — Job allocation, file management, internal tasks (e.g., Sarty allocates SBS jobs as admin time)
- `MEETINGS` — Team meetings, client calls
- `SPECIAL` — One-off assignments outside normal workflow
- `MISC` — Anything that doesn't fit above

**Billable flag**: When `billable = true` and `client_code` is provided, the approved hours feed into client billing as a supplemental line item. Example: Sarty's SBS admin time for job allocation is billable to SBS.

### Who submits
- TEAM_LEAD: for their team members only (scope: TEAM)
- PM: for any staff (scope: ALL)
- CEO / HR_ACCOUNTING: for anyone (scope: ALL)
- Designers CANNOT submit their own supplemental hours — only a TL/supervisor can

### New RBAC permission: `SUPPLEMENTAL_HOURS_SUBMIT`
- TEAM_LEAD: TEAM scope
- PM: ALL scope
- CEO: ALL scope
- HR_ACCOUNTING: ALL scope
- All other roles: denied

### Approval flow
New RBAC permission: `SUPPLEMENTAL_HOURS_APPROVE`
- CEO: ALL scope
- HR_ACCOUNTING: ALL scope
- No other roles

Submitted rows start as `status: 'PENDING_APPROVAL'`. CEO or HR_ACCOUNTING approves → appends an APPROVED event row. Rejects → appends a REJECTED row with `approval_notes`. Append-only per Rule A5.

### Portal UI
**TL/PM view**: "Submit Supplemental Hours" form — select team member, category dropdown, hours, date, client (optional), billable checkbox (enabled only when client selected), notes. Bulk mode: submit multiple entries at once for the same period.

**CEO/HR view**: "Supplemental Hours Approvals" panel — pending entries grouped by period, with Approve/Reject buttons per entry or bulk approve. Shows submitter, category, hours, billable flag, notes.

---

## Piece 2 — Pre-Payroll Timesheet Gate (P1 → P2 link)

### Problem
Payroll currently runs off raw FACT_WORK_LOGS regardless of whether designers confirmed their hours.

### Design
Before `runPayrollRun()` processes hours, it reads `FACT_TIMESHEET_CONFIRMATIONS` for the period.
- If all designers have confirmed (or been confirmed on-behalf): proceed normally.
- If some are pending: return a warning object listing who hasn't confirmed, BUT do not block.
- CEO can pass `{ forceRun: true }` to override and run anyway (covers leavers, no-shows).
- The portal "Run Payroll" button shows the warning first and asks "Run anyway?" before sending `forceRun: true`.
- Log the override: if forceRun is used, write a log entry noting which designers were unconfirmed.

---

## Piece 3 — HR Approval Path (RBAC expansion)

### Problem
Currently only CEO can run payroll and approve. When CEO is travelling, payroll is blocked.

### CTO-approved RBAC change
**Grant HR_ACCOUNTING the following permissions** (currently all false):
- `PAYROLL_RUN: true`
- `APPROVE_ALL_PAYROLL: true`

**Also expand `enforceFinancialAccess()`**:
- Add `PAYROLL_RUN` and `APPROVE_ALL_PAYROLL` to `HR_ACCOUNTING_FINANCIAL_ACTIONS_` (currently at RBAC.gs:1223).

**Keep `PAYROLL_COMMIT` and `BONUS_COMMIT` as CEO-only** — HR can run the calculation and approve confirmations, but the supervisor bonus commit stays CEO-gated.

Both CEO and HR receive the paystub summary email (already goes to HR via `resolveHrReviewRecipient_()` at :713; ensure CEO also gets a copy when HR triggers the run).

---

## Piece 4 — Period Lock (formalize)

### Problem
`approveAllPayroll()` writes PROCESSED rows, but nothing prevents re-running payroll for that period. Idempotency catches it silently, but there's no explicit "this period is sealed" concept.

### Design
- After `approveAllPayroll()` completes, append a `PAYROLL_PERIOD_LOCKED` row to `FACT_PAYROLL_LEDGER`.
- Any call to `runPayrollRun()` or `runBonusRun()` for a locked period returns an error (not just an idempotency skip — an explicit "period is locked" message).
- Supplemental hours submissions for a locked period are rejected at validation.
- **Unlock**: CEO-only. New permission `PAYROLL_PERIOD_UNLOCK`. Appends a `PAYROLL_PERIOD_UNLOCKED` row. The latest lock/unlock row determines state.
- Unlock button visible only to CEO on the Leader Dashboard, only for locked periods.

---

## Build Sequence

1. `FACT_SUPPLEMENTAL_HOURS` table + DAL registration (write permissions for new handler module)
2. `SupplementalHoursHandler.gs` in `src/10-payroll/` — queue handler for TL submissions. RBAC `SUPPLEMENTAL_HOURS_SUBMIT` as first statement. Validation: category in fixed list, hours > 0, work_date valid, client_code resolves if provided, billable requires client_code.
3. `SupplementalHoursApprovalHandler.gs` in `src/10-payroll/` — queue handler for CEO/HR approve/reject. RBAC `SUPPLEMENTAL_HOURS_APPROVE` as first statement.
4. `SupplementalHoursEngine.gs` in `src/10-payroll/` — read-only functions: `getPendingApprovals(periodId)`, `getApprovedHours(personCode, periodId)`, `getSupplementalDashboard(periodId)`.
5. Portal functions in a new `SupplementalHoursPortal.gs` in `src/07-portal/`:
   - `portal_submitSupplementalHours(ptoken, payload)` — TL/PM submits
   - `portal_getSupplementalApprovals(ptoken, periodId)` — CEO/HR sees pending
   - `portal_approveSupplementalHours(ptoken, eventId)` — approve one
   - `portal_rejectSupplementalHours(ptoken, eventId, reason)` — reject one
   - `portal_bulkApproveSupplementalHours(ptoken, eventIds)` — approve batch
6. Portal UI — TL/PM "Submit Supplemental Hours" form in PortalView.html
7. Portal UI — CEO/HR "Supplemental Hours Approvals" panel in PortalView.html
8. Wire approved supplemental hours into `PayrollEngine.runPayrollRun()` — add supplemental_hours and supplemental_pay to the payroll row. Paystub email updated to show supplemental line.
9. Pre-payroll timesheet gate — modify `runPayrollRun()` to check FACT_TIMESHEET_CONFIRMATIONS. Warning + forceRun flag.
10. HR approval path — RBAC changes to HR_ACCOUNTING (PAYROLL_RUN, APPROVE_ALL_PAYROLL, enforceFinancialAccess expansion). Ensure CEO gets email copy when HR triggers run.
11. Period lock — PAYROLL_PERIOD_LOCKED/UNLOCKED event types, check in runPayrollRun/runBonusRun, CEO-only unlock button.
12. Tests — DEV only, synthetic actors (TEST-CLIENT, test-*@test.blc.internal). Test all RBAC denials, happy paths, duplicates, approval flows, lock/unlock.
13. Triggers — if any new scheduled processing is needed.

---

## Rules Reminder
- A2: ALL sheet access through getDAL()
- A3: All submissions → queue → handler
- A5: FACT tables append-only
- S1: RBAC.enforcePermission() first statement in every handler
- R3: RBAC first, always — before JSON.parse, before Logger.info
- R10: All testing in DEV only, synthetic test actors
- D2: Idempotency before every FACT write
- P1: Quota guard in loops > 20 records
- RC1: Cite function locations with file:line in all responses

---

## CTO Decisions Already Made
1. Supplemental hours categories: TRAINING, ADMIN, MEETINGS, SPECIAL, MISC (fixed list)
2. Billable flag per entry — ties to client billing when approved
3. CEO OR HR_ACCOUNTING can approve supplemental hours and payroll (dual approval path)
4. Period lock with CEO-only unlock
5. Pre-payroll gate is a warning, not a hard block — CEO can forceRun
6. HR_ACCOUNTING gets PAYROLL_RUN and APPROVE_ALL_PAYROLL (CTO-approved RBAC expansion)
7. PAYROLL_COMMIT and BONUS_COMMIT stay CEO-only
8. Supplemental rate = `hours × pay_design` in INR. ALL staff rates are INR. No FX conversion for supplemental pay.
9. Late supplemental hours for a locked period: REJECT at submission. CEO must unlock the period first.
10. forceRun overrides the timesheet confirmation gate ONLY. Supplemental hours must be APPROVED to enter payroll calc — pending/unapproved never included.
11. TL team scope for supplemental submissions: use `supervisor_code` from DIM_STAFF_ROSTER. TL can submit only for staff whose `supervisor_code = TL's person_code`.

---

## CRITICAL — Currency Architecture
**ALL payroll is INR. No exceptions.**
- Every designer's `pay_design` and `pay_qc` in DIM_STAFF_ROSTER is INR
- Supplemental pay = `hours × pay_design` in INR — NO currency conversion
- The existing `toInr_()` / `fxCache` path in PayrollEngine is legacy from when some supervisors had CAD rates. All current staff are INR.
- Do NOT add any FX conversion logic to supplemental hours code
- INR → CAD conversion happens ONLY at the REPORTING layer (CEO dashboard, FCF) — never in payroll

---

## Architecture Note — Payroll Validation Layer (future)
A separate PayrollReconciliationEngine (CFO-style automated check) will be built as a post-payroll validation step. It will:
- Cross-check payroll hours against confirmed timesheets
- Verify supplemental hours totals match approved entries
- Flag anomalies (unusual hour counts, missing confirmations, rate changes)
- Run automatically after every payroll run, before CEO/HR final approval
- This is a FUTURE addition (not part of this P2 build) — noted here for architecture planning

---

## Architecture Note — FCF / CEO Dashboard (Priority 6)
The Free Cash Flow dashboard converts INR payroll totals to CAD at DISPLAY TIME using DIM_FX_RATES. The FX rate is never stored in payroll rows — applied at render time so the dashboard always reflects the latest rate. This is a reporting concern, not a payroll concern. Separate module in src/11-reporting/ or a new src/14-reporting-dashboard/.
