# Priority 1 — Billing Reconciliation & Designer Timesheet Confirmation

## CTO Brief for Claude Code (2026-12-09)
**Target: Operational by January 1, 2027**
**Priority: HIGHEST — money out the door must be accurate**

---

## Business Problem

Before client timesheets are sent out, each designer must confirm their own hours are correct. Currently, timesheets are generated and sent to the client without individual designer verification. This creates a risk of billing errors that damage client trust and cause reconciliation headaches.

**The flow we need:**
```
Period closes
  → System generates per-designer timesheets (job #, client, product, hours, date)
  → Each designer gets a portal page to review and confirm their hours
  → Designers approve or dispute (with notes)
  → Dashboard tracks confirmed vs. pending (auto-reminders at day 3 and day 5)
  → Once ALL designers for a client confirm → consolidated timesheet marked "ready to send"
  → Final timesheet emailed to HR for client delivery
```

---

## What Already Exists (DO NOT rebuild)

### ClientTimesheetEngine.gs — `src/11-reporting/ClientTimesheetEngine.gs`
- `generate(periodId)` at :376 — generates full client timesheet for a semi-monthly period
- `getEntries_(clientCode, periodId)` at :298 — returns work log entries grouped by client
- `buildDesignerSummary_(entries, staffDetailMap)` at :587 — summarizes hours per designer (name, role, hours)
- `buildTimesheetHtml_(...)` at :613 — renders timesheet as styled HTML
- `exportHtmlAsPdf_(...)` at :711 — exports HTML to Drive PDF
- `generateForClient_(clientCode, periodId)` at :725 — generates for one client
- Period format: `'YYYY-MMA'` (1st–15th) or `'YYYY-MMB'` (16th–end of month)
- Partition: `FACT_WORK_LOGS|YYYY-MM`

### Portal — `src/07-portal/Portal.gs` + `PortalView.html`
- `portal_getMyHours(ptoken)` at Portal.gs:538 — already shows a designer their own hours for the current period
- "My Hours" section in PortalView.html at :414 — existing UI panel with search/filter
- `portal_generateTimesheetPdf(ptoken, clientCode, startDate, endDate)` at Portal.gs:606 — CEO/HR can already generate PDFs

### PayrollEngine.gs — `src/10-payroll/PayrollEngine.gs`
- Downstream consumer — will use confirmed timesheets as input for Priority 2

### Pre-Billing Gate — `PreBillingGate.gs`
- Already runs data integrity checks before timesheet generation
- Per-client isolation: individual client blockers don't block other clients

---

## What Needs to Be Built

### 1. New FACT Table: `FACT_TIMESHEET_CONFIRMATIONS`

Append-only (Rule A5). One row per designer per period confirmation action.

| Column | Type | Description |
|--------|------|-------------|
| event_id | string | Identifiers.generateId() |
| period_id | string | e.g. '2026-12A' |
| person_code | string | Designer's person_code |
| client_code | string | Client the hours are for |
| action | string | 'CONFIRMED' or 'DISPUTED' |
| total_hours | number | Total hours being confirmed/disputed |
| dispute_notes | string | Required if action=DISPUTED, null otherwise |
| created_at | ISO string | Timestamp |
| created_by | string | person_code of the confirming designer |

**DAL registration:** Add `FACT_TIMESHEET_CONFIRMATIONS` to `WRITE_PERMISSIONS` in DAL.gs with caller module `TimesheetConfirmationHandler`.

### 2. New Handler: `TimesheetConfirmationHandler.gs` — `src/11-reporting/`

Module T11. Standard handler pattern:
- `handle(queueItem)` — RBAC first (Rule S1), then validate, then write
- RBAC: designer can only confirm their OWN timesheet (scope: SELF)
- Validation: period must be valid, hours must match current work log total
- Idempotency: one confirmation per person_code + period_id + client_code (allow re-confirmation to update dispute→confirmed)

### 3. New Engine: `TimesheetConfirmationEngine.gs` — `src/11-reporting/`

Business logic:
- `getDesignerTimesheet(personCode, periodId)` — returns the designer's work log entries for the period, grouped by: job #, client name, product, hours, date worked. Reuse `ClientTimesheetEngine.getEntries_()` and filter to this designer.
- `getConfirmationStatus(periodId)` — returns all designers for the period with status: PENDING / CONFIRMED / DISPUTED. Cross-references `FACT_TIMESHEET_CONFIRMATIONS` against the list of designers who logged hours.
- `isClientReady(clientCode, periodId)` — returns true if ALL designers who logged hours for this client in this period have confirmed.
- `getAllReadyClients(periodId)` — returns list of clients where all designers confirmed.
- `sendReminders(periodId)` — sends portal notification to designers who haven't confirmed. Auto-trigger at day 3 and day 5 after period close.

### 4. Portal Pages (PortalView.html + Portal.gs)

**Designer view — "Confirm My Hours":**
- New portal section (like "My Hours" but for confirmation)
- Shows: table of job #, client, product, hours, date — for the period being confirmed
- Two buttons: ✅ Confirm | ❌ Dispute (opens notes field)
- Only visible during confirmation window (after period close, before client send deadline)

**CEO/HR Dashboard — "Timesheet Confirmation Tracker":**
- Shows all designers, grouped by client
- Status per designer: ✅ Confirmed | ⏳ Pending | ❌ Disputed
- Per-client status: "Ready to Send" (all confirmed) | "X of Y confirmed"
- "Send to HR" button appears when a client is 100% confirmed
- Reminder buttons: "Send Reminder" for individual designers or "Remind All Pending"

**Portal functions needed:**
- `portal_getMyTimesheetForConfirmation(ptoken, periodId)` — designer's data
- `portal_confirmTimesheet(ptoken, periodId, clientCode)` — confirm action
- `portal_disputeTimesheet(ptoken, periodId, clientCode, notes)` — dispute action
- `portal_getConfirmationDashboard(ptoken, periodId)` — CEO/HR tracker view
- `portal_sendTimesheetReminder(ptoken, periodId, personCode)` — send reminder
- `portal_markClientReadyForHR(ptoken, periodId, clientCode)` — final send trigger

### 5. Email Notifications

Using existing email patterns (see `StaffOnboardingMailer.gs`, `sendRatingRequests`):
- **Period close notification** — "Your timesheet for [period] is ready for review. Please confirm in the portal."
- **Reminder (day 3)** — "Reminder: Your timesheet for [period] has not been confirmed yet."
- **Reminder (day 5)** — "URGENT: Your timesheet for [period] must be confirmed today."
- **Client ready notification to HR** — "All designers have confirmed timesheets for [client] / [period]. Ready to send."

### 6. Automated Trigger

- After period close (1st and 16th of each month), auto-generate confirmation requests
- Day 3 and day 5 auto-reminders for pending confirmations
- Can be a time-driven trigger or added to existing QueueProcessor cycle

---

## Architecture Rules to Follow

- **A2**: All sheet access through DAL — never SpreadsheetApp directly
- **A5**: FACT_TIMESHEET_CONFIRMATIONS is append-only — no updates/deletes
- **S1**: RBAC.enforcePermission() first in every handler
- **D1**: Idempotency check before every FACT write
- **A3**: Confirmation submissions go through the queue (portal submit → STG_PROCESSING_QUEUE → handler)
- **R10**: Build and test in DEV first, using synthetic test actors only (test-designer@test.blc.internal, TEST-CLIENT)
- **A8**: One module per file, max ~500 lines

---

## Known Reconciliation Risks (from D7 in data-integrity.md)

These are documented divergence risks between ClientTimesheetEngine and PayrollEngine — the confirmation flow does NOT fix them, but be aware:

1. `ClientTimesheetEngine.buildWorkLogEntries_` drops rows whose `job_number` doesn't resolve — PayrollEngine still pays for those hours
2. `ClientTimesheetEngine` excludes rows with unparseable `work_date` — PayrollEngine doesn't
3. PayrollEngine reads whole month partition; ClientTimesheetEngine filters to exact half-month window

**These need a separate reconciliation gate (future work), not part of this build.**

---

## Suggested Build Sequence

1. Create `FACT_TIMESHEET_CONFIRMATIONS` table + DAL registration
2. Build `TimesheetConfirmationEngine.gs` (business logic, reusing ClientTimesheetEngine helpers)
3. Build `TimesheetConfirmationHandler.gs` (queue handler)
4. Build portal functions in Portal.gs
5. Build designer confirmation UI in PortalView.html
6. Build CEO/HR dashboard panel in PortalView.html
7. Build email notifications
8. Write tests (DEV only, synthetic actors)
9. Set up triggers
10. UAT with 2–3 real designers

---

## Dependencies

- None blocked — all building blocks exist
- Priority 2 (payroll) depends on this being done first — confirmed timesheets feed payroll

---

## Out of Scope (for this build)

- Payroll integration (Priority 2)
- SOP compliance (Priority 3)
- Supplemental hours (training/admin) — Priority 2
- Xero sync — Priority 7
