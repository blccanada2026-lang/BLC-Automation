# Design: Idempotency Store — Headroom Purge + TTL (Option C)

**Date:** 2026-12-02 · **Status:** APPROVED 2026-12-02 (see §8) — PR 1 implemented on `fix/pq2-idempotency-store` · **Task:** PQ-2 (follow-up to PQ-1, 2026-09-01)
**Modules:** T3 Infrastructure (`src/03-infrastructure/`), handler mark-ordering fix (`src/06-handlers/`),
one T9 monitor check. **R9 note:** touches the work-log/QC/job write path → needs explicit approval of scope.

---

## 1. Problem

`IdempotencyEngine.checkAndMark()` (`src/03-infrastructure/IdempotencyEngine.gs:29`) writes a
permanent `IDEM_<key>` Script Property per processed item and never expires it. Script Properties
has a hard 512,000-char store limit. PQ-1 purged 2,994 migration keys on 2026-09-01
(524,258 → 340,940 chars); the store refilled by **2026-11-11 20:35 UTC** (~171K chars in 71 days,
~2.4K chars/day). Since then **every new-key `setProperty()` in the project fails**:

| Writer | Effect while full |
|---|---|
| `IdempotencyEngine.checkAndMark()` | Fails open (logs `IDEMPOTENCY_STORE_FULL`, 984× so far). Loses the cross-month retry backstop; `WorkLogCorrectionHandler` loses its only guard. |
| `BillingEngine.gs:597` `INVOICE_GROUP_<period>` | Unguarded — a billing run for any new period (2026-11A onward) likely throws. |
| `ClientFeedback.gs:534` form-id save | Form is created *before* the save, so each send likely creates another orphan form. |
| `TimesheetNotifier.gs:166` sent-markers | Duplicate-send guard lost. |

**Damage assessment (2026-12-02, read-only):** zero repeated `idempotency_key` values in Nov/Dec
`FACT_WORK_LOGS`/`FACT_JOB_EVENTS`/`FACT_QC_EVENTS`, zero Nov↔Dec key overlap. The only duplicate
(AR001, 1h, 2026-11-02) is two distinct queue items 11s apart — predates the store filling and is
outside what this engine can catch.

Option A alone (age purge) already happened once (PQ-1) and recurred in 10 weeks. Option B (sheet
storage) adds a Sheets read per check inside a queue processor already hitting Sheets timeouts.
**Option C = immediate headroom from known cruft + a TTL so the store reaches a steady state.**

### 1.1 Pre-existing bug that restoring headroom re-arms

Every handler marks the key **before** `DAL.ensurePartition()` (and, in `WorkLogHandler`, before the
16-hour daily-cap check), but only `clear()`s it in the `catch` around `appendRow`. Verified sites:

| Handler | Mark | Uncovered throws before the guarded write |
|---|---|---|
| `WorkLogHandler.gs` | :333 | 16h cap throw (:365), `ensurePartition` (:372) |
| `JobCreateHandler.gs` | :501 | `ensurePartition` wrapper rethrow (:576–591) |
| `QCHandler.gs` | :173 (+2 sibling paths) | `ensurePartition` (:179) |
| `WorkLogCorrectionHandler.gs` | :555 / :661 / :781 | `ensurePartition` (+7 lines each; reassign has two) |

If any of those throws (e.g. the 2026-12-01 13:54 Sheets timeout, which hit while a new partition was
being created), the key stays set; the queue retry then returns `DUPLICATE` and the submission is
**silently dropped**. While the store was full the key never persisted, which is why the 1 Dec retry
succeeded. Once headroom returns, this failure mode is live again — so the fix ships **with or before**
the purge. No `*_DUPLICATE_XPERIOD` skip was found in `_SYS_LOGS` 2026-10-30 → 2026-12-02; older
history is checked in step 0.

**Visible behavior change after the fix.** A work log over the 16h daily cap used to throw once, then
complete silently as `DUPLICATE` on retry (a silent drop). It now throws on every retry and
dead-letters, with ERROR logs that `ExecutionHealthMonitor` alerts on. That is correct, but expect DLQ
count and alerts to rise slightly.

**Known, out of scope (flag only, R9).** `WorkLogCorrectionHandler.handleReassign` makes both appends in
one `try`. If the VOID append succeeds and the NEW append fails, `clear()` runs and the retry appends
the VOID row again. That handler has no FACT-level `isDuplicate_` to catch it. This predates PQ-2 and
the reorder doesn't make it worse. It needs a separate approved fix.

**PROD evidence for the purge gate (read 2026-12-02).** `MIGRATION_NORMALIZED` has 5,621 rows. Every
VALID (entity_type, batch) group is fully REPLAYED: JOB/B-001 1,752; WORK_LOG B-001 2,783, B-002 427,
B-004 619; CLIENT/B-001 6; STAFF/B-001 18. There are no BILLING or PAYROLL rows, so any `MIGR-BILL`/`MIGR-PAY` keys
(and keys tagged with batches that have no rows) stay NOT CLEAN and are skipped.

---

## 2. Goals / Non-goals

**Goals**
1. Restore write headroom in PROD now (unblocks billing, feedback, notifier).
2. Close the mark-before-validation gap (§1.1) so headroom doesn't re-arm silent drops.
3. Make the idempotency store self-limiting: steady state well below the limit, no manual purges.
4. Make "store full" loud, never silent again.
5. `checkAndMark` / `clear` keep their exact contract.

**Non-goals (separate tasks)**
- Content-level double-submit race for work logs (the AR001 class — `isContentDuplicate_` exists at
  `WorkLogHandler.gs:349` but didn't catch two items 11s apart).
- Fixing `ClientFeedback.gs` create-then-save ordering and `BillingEngine.gs:597`'s unguarded write.
- Moving to `_SYS_IDEMPOTENCY` (Option B) — revisit only if C proves insufficient.

---

## 3. Design

### 3.1 Handler fix — mark immediately before the guarded write

In each site in §1.1, move the `IdempotencyEngine.checkAndMark()` block down so it sits directly
above the `try { DAL.appendRow(...) } catch { clear(); throw }` block — after every validation,
cap check and `ensurePartition`. Nothing between the mark and the write may throw. The FACT-level
`isDuplicate_` check stays where it is. Pure reordering: no new logic, no new branches.

### 3.2 Key classes — what may ever be auto-pruned

Pruning is **allow-list only**:

| Prefix (after `IDEM_`) | Source | Why prunable |
|---|---|---|
| `WORK_LOG_` | `WorkLogHandler.gs:112` | FACT `isDuplicate_` re-checks the current partition |
| `JOB_CREATE_` | `JobCreateHandler.gs:168` | same |
| `QC_SUBMIT_` | `QCHandler.gs:100` (submit/approve/reject) | same |
| `PERF_RATING\|` | `PortalData.gs:834` | key contains a random id — can never match again |

**Never auto-pruned:** `WL_AMEND_`, `WL_VOID_`, `WL_REASSIGN_` (the Script Property is the *only*
guard in `WorkLogCorrectionHandler`; ~20 keys, negligible size), `MIGR-*`, `RECON-*`,
`ORPHAN_JOB_FIX_*`, `TEST_*`, `MIGRATED_QC_APPROVE|*`, `PAYROLL_*`, `NORSPAN_CLIENT_FIX_*`,
`SOP_CHECK_*`, recon-filler prefixes, and **any prefix not on the list**. These guard one-off
fixers/migrations against re-runs. Non-`IDEM_` properties (secrets, `PORTAL_BASE_URL`,
`FEEDBACK_FORM_*`, …) are never candidates.

### 3.3 TTL — 45 days, and why it is safe

- Reuse `Config.LIMITS.idempotencyTtlDays` (`Config.gs:433`); change **30 → 45** and fix its comment
  (it currently refers to `_SYS_IDEMPOTENCY`).
- A prunable key matters only for a retry of the *same* queue item after the month rolls over.
  Verified paths that can re-run an old item:
  - QueueProcessor retries: minutes, within `deadLetterAfterAttempts` (3).
  - `runDeadLetterRecovery` (`DataSelfHealing.gs`): sets old `DEAD_LETTER` items back to `PENDING`,
    **no upper age bound**. Safe after §3.1: a dead-lettered item failed before or at its write, so its
    key was cleared (or never marked) and no FACT row exists — the revival writes once.
  - Residual risk: an item whose `appendRow` succeeded but which later dead-lettered for a
    post-write reason. On retry it returns `DUPLICATE` (key present) and completes, so it doesn't stay
    dead-lettered. Accepted; called out for review.

### 3.4 `IdempotencyEngine.gs` changes (~85 → ~150 lines)

1. **Stamp instead of `'1'`.** `checkAndMark()` stores the mark date `YYYY-MM-DD` (script TZ). The read
   path (`getProperty(...) !== null`) ignores the value, so old and new code are compatible both ways.
2. **Fail loud.** On `setProperty` failure: `Logger.error('IDEMPOTENCY_STORE_FULL', …)` once per
   execution, still return `true` (fail-open unchanged). `ExecutionHealthMonitor` already alerts on
   ERROR entries from any module in the last 30 min (`ExecutionHealthMonitor.gs:6,128`), so this
   reaches email within 15 minutes.
3. **`pruneExpired(opts)`** — `opts = { dryRun = true, maxDeletes = 500, now }`.
   - One `getProperties()` read; for each allow-listed `IDEM_` key whose value is a valid
     `YYYY-MM-DD` older than TTL → `deleteProperty(key)`.
   - Legacy value `'1'` → **skipped** (unknown age; handled once by §3.6 B).
   - Quota guard every 20 deletes (`HealthMonitor.isApproachingLimit()`, Rule P1); stops at `maxDeletes`.
   - Returns `{ scanned, eligible, deleted, legacySkipped, storeChars, storePct, partial }`.
   - **Never** calls `deleteAllProperties()` or `setProperties(obj, true)` (PQ-1 rule).
4. **`getStoreUsage()`** → `{ keys, chars, pct, idemKeys }` (sum of key+value lengths — the accounting
   that matched the real failure point in PQ-1).

Public surface becomes `checkAndMark, clear, resetCache, pruneExpired, getStoreUsage`.

### 3.5 Scheduling — own trigger pair

- `runIdempotencyPrune()` — `pruneExpired({ dryRun: false })`, logs the result via `Logger.info`.
- `runInstallIdempotencyPruneTrigger()` / `runRemoveIdempotencyPruneTrigger()` — daily **02:00**,
  idempotent (delete-then-create, touching only this handler). Kept separate from
  `runInstallDataIntegrityTriggers()` so a rollback never touches the 04/05/06/Sunday triggers.

### 3.6 One-time maintenance (in `IdempotencyPropertiesMaintenance.gs`)

Dry-run by default, ≤1,000 per execution, fresh recount each run, self-terminating — the PQ-1 pattern.

**A. Headroom purge — every migration-replay key class** (approved: "purge all leftover migration key types").
- Classes (`IDEM_MIGR_CLASSES_`): `IDEM_MIGR-WL-`, `-JOB-`, `-CLIENT-`, `-STAFF-`, `-BILL-`, `-PAY-` →
  `MIGRATION_NORMALIZED.entity_type` WORK_LOG / JOB / CLIENT / STAFF / BILLING / PAYROLL.
- `exportIdemMigrKeysBeforePurge()` exports all of them to one `idem_migr_export_*.txt` Drive file;
  `restoreIdemMigrKeysFromExport(fileId)` restores only those prefixes.
- `verifyIdemMigrPurgeSafety()` (read-only) groups keys by (class, batch). A group is CLEAN only if the
  batch has VALID rows for that entity_type and none is un-REPLAYED. Any installed trigger whose handler
  matches `/replay|import|normaliz|recon|fill/i` blocks everything.
- `purgeIdemMigrKeysBatch()` re-runs that check every call and deletes ≤1,000 keys that are in a CLEAN
  group **and** present in the newest export file; refuses with no export. PQ-1's BATCH-004 exclusion is
  replaced by the per-group gate (BATCH-004 is purged only if fully REPLAYED).
- Out of scope: recon-filler keys (`RECON-*`, per-filler prefixes), one-off fixer keys — not replay keys.

**B. Legacy stamp migration — `migrateLegacyIdemKeys(dryRun)`** (PR 2).
For allow-listed keys whose value is `'1'`, resolve the queue item in `STG_PROCESSING_QUEUE`
(`created_at`, falling back to `updated_at` — known `created_at` bug):
item `COMPLETED` and older than TTL → delete; otherwise → overwrite with the item's date (or today if
unresolvable). Runs **after** A (stamping adds 9 chars per key and needs headroom).

### 3.7 Monitoring — Check 11

New **Check 11 — Properties store usage** in `DataIntegrityChecks_Entity.gs` (422 → ~445 lines), wired
into `runDataIntegrityChecks()` (`DataIntegrityMonitor.gs:105`): `getStoreUsage().pct ≥ 85` → HIGH
(daily digest), `≥ 70` → MEDIUM (weekly). No `_SYS_LOGS` scan (111k rows; the 15-min ERROR alert in
§3.4 already covers the "full right now" case).

---

## 4. Capacity check

Steady state after TTL: ~47 new allow-listed keys/day × 45 days ≈ 2,100 keys × ~60 chars ≈ **125K chars**,
plus non-pruned classes (MIGR-WL BATCH-004, fixer keys, non-IDEM config). Exact baseline comes from
step 0; proceed only if projected steady state is < 60% of 512,000.

---

## 5. Rollout (DEV first — R10)

Work happens on a new branch `fix/pq2-idempotency-store` cut from `main` (not from
`diag/cross-month-worklog-audit`, which has 2 unpushed commits that must not ride along to PROD).
This spec moves there.

| # | Step | Env | Writes PROD? | Gate |
|---|---|---|---|---|
| 0 | Read-only baseline: scratch store-size/age script (per-class totals incl. `MIGR-JOB` — `censusIdemMigrKeys()` can't size it: it groups by the first two `_` segments, so every `MIGR-JOB-…` key is its own group); `_SYS_LOGS` scan for historical `*_DUPLICATE_XPERIOD` | PROD | No | Numbers recorded |
| 1 | **PR 1 (small):** §3.1 handler reorder + prefix param on the 3 PQ-1 functions + `MIGR-JOB` purge. Jest + DEV run | DEV | No | Tests green; DEV export→delete→restore round-trip proven |
| 2 | Merge to `main`, `git push`, `npm run push:prod` (never editor paste) | PROD | Code | R5/R6 checklist |
| 3 | Verification chain (§3.6 A), export, purge `MIGR-JOB` in batches | PROD | **Deletes** | **Raj approval at execution time** |
| 4 | Confirm headroom; re-run November billing (2026-11A/B) | PROD | Billing | No new `IDEMPOTENCY_STORE_FULL` |
| 5 | **PR 2:** engine stamp + fail-loud + `pruneExpired` + Check 11 + trigger pair + legacy migration. Jest + in-GAS DEV run (§3.1 standing rule) | DEV | No | DEV prune dry-run + real run on synthetic `TEST-` keys |
| 6 | Push PR 2; `migrateLegacyIdemKeys(true)` then `(false)` in batches | PROD | **Writes/deletes** | **Raj approval** |
| 7 | `runInstallIdempotencyPruneTrigger()`; verify with `runListTriggers()` | PROD | Trigger | 02:00 prune present |
| 8 | Watch 7 days: Check 11 %, prune results, zero store-full errors | PROD | No | Close PQ-2 |

Steps 0–4 are the urgent half and stand alone.

## 6. Testing

Jest, with a PropertiesService mock that **enforces the char limit and throws on overflow** (the mock
must be able to reproduce the real failure — PROJECT_MEMORY §3.1):
- Handler reorder: `ensurePartition` / 16h-cap throw → key NOT left set; retry processes the item
  (regression test for §1.1, one per handler site).
- Engine: new keys stamped; read path unchanged; legacy `'1'` still dedupes; store-full → returns
  `true`, one ERROR per execution.
- Prune: deletes only allow-listed + expired; skips legacy `'1'`; never touches `WL_*`, other `IDEM_`,
  or non-`IDEM_` keys (assert secrets untouched); TTL boundary 44/45/46 days; `dryRun` writes nothing;
  `maxDeletes` honored; quota guard → `partial: true`.
- Legacy migration: COMPLETED+old → deleted; young/unresolvable → stamped.
- `MIGR-JOB` purge: fresh recount, batch cap, self-terminates, export count == census count.
- Check 11 thresholds.

DEV in-GAS runs behind a `Config.isDev()` guard with synthetic `TEST-` keys only (R10).

## 7. Rollback

- PR 2: run `runRemoveIdempotencyPruneTrigger()` **first**, then revert. Values revert to `'1'`; dated
  keys still dedupe (value ignored on read).
- PR 1 handler reorder: plain revert (restores the old ordering, including its §1.1 bug).
- Purges: `restoreIdemMigrKeysFromExport(fileId, prefix)` from the Drive export.

## 8. Decisions (Raj, 2026-12-02)

1. TTL 45 days — approved.
2. §3.1 handler reorder — approved, in scope; R9 acknowledged.
3. Purge all leftover migration-replay key classes (not just `MIGR-JOB`) — approved, gated per §3.6 A.
4. November billing was NOT attempted — `FACT_BILLING_LEDGER` has no November tabs, so no
   `INVOICE_GROUP_2026-11*` write has failed yet. Run 2026-11A/B only after the purge restores headroom.

## 9. PR 2 as built (`fix/pq2-idempotency-ttl`, 2026-12-02)

Raj's PR 2 request changed two thresholds from the draft:
- **ERROR alert at ≥80%.** `runIdempotencyPrune()` (`IdempotencyPruneJob.gs`) logs
  `IDEMPOTENCY_STORE_HIGH` at ERROR after the nightly prune if the store is still ≥80%.
  `ExecutionHealthMonitor` emails ERRORs within 15 min. Store-full failures in `checkAndMark` also log
  ERROR, once per execution.
- **Check 11 is HIGH at ≥80% (was 85%) and MEDIUM at ≥70%.** It logs `IDEMPOTENCY_STORE_USAGE` (INFO) on
  every run, and the daily digest intro includes "Script Properties store: X% full." **Limitation:** the
  digest email still goes out only on days with HIGH findings. On a quiet day the % appears only in
  `_SYS_LOGS`. Check 11 deliberately does not emit a daily INFO finding, because that would break the
  "All clear" result and the issue counts.

**Legacy migration (§3.6 B), `migrateLegacyIdemKeys(dryRun)` / `migrateLegacyIdemKeysLive()`.**
For each allow-listed key whose value is `'1'`, the migration looks up the queue item in
`STG_PROCESSING_QUEUE` (`created_at`, falling back to `updated_at`):
- COMPLETED and older than 45 days → delete.
- COMPLETED within 45 days → stamp with the item's date.
- Not COMPLETED, not found, or no date → stamp with today. This is conservative: the key is kept a full TTL.
- `PERF_RATING|` keys → delete. Each holds a random id, so it can never match again.

It deletes at most 1,000 per run and runs deletes before stamps, because stamps add 9 chars each. Stamps
are written via `setProperties(chunk ≤500, false)`. Stamping everything with today's date was rejected:
it defers every deletion by 45 days while the store keeps growing.

**PROD order:** deploy → `previewIdempotencyPrune()` and `migrateLegacyIdemKeys()` (dry run) →
`migrateLegacyIdemKeysLive()` with Raj's approval, repeated until 0 legacy keys remain →
`runInstallIdempotencyPruneTrigger()`. If the store is ≥80% before the migration, expect the ERROR alert
on the first nightly run.

