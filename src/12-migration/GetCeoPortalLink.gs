// ============================================================
// GetCeoPortalLink.gs — TEMPORARY one-time utility (2026-12-04)
// src/12-migration/GetCeoPortalLink.gs
//
// Prints the CEO's personal portal URL (PORTAL_BASE_URL + ?pt=<signed
// token for person_code CEO>) to the Apps Script execution log, so Raj
// can open the portal as CEO from any browser.
//
// HOW TO RUN (PROD editor): runGetCEOPortalLink() → copy the URL from
// the Execution log → bookmark it.
//
// The URL is a CEO-level bearer credential: anyone holding it is CEO in
// the portal until PORTAL_LINK_SECRET is rotated. Printed with
// console.log() only — the execution log, never _SYS_LOGS (the project
// Logger writes to a sheet and has no .log()).
//
// DELETE THIS FILE after use. Deleting it does not invalidate the link.
// ============================================================

/** Logs the CEO's personal portal URL. Read-only — no writes, no email. */
function runGetCEOPortalLink() {
  var url = PortalAuth.buildPersonalLink('CEO');
  console.log(url);
  return url;
}
