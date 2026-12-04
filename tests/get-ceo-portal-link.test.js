/**
 * get-ceo-portal-link.test.js — temporary utility runGetCEOPortalLink().
 * Pins: URL = PORTAL_BASE_URL + ?pt=<token for person_code CEO>, printed via
 * console.log only (never the project Logger, which writes to _SYS_LOGS).
 */
const fs   = require('fs');
const path = require('path');

test('logs PORTAL_BASE_URL with a verifiable CEO token, via console.log only', () => {
  const props = { PORTAL_LINK_SECRET: 'test-secret', PORTAL_BASE_URL: 'https://script.google.com/macros/s/X/exec' };
  global.PropertiesService = { getScriptProperties: () => ({ getProperty: k => props[k] || null }) };
  global.Utilities = {
    computeHmacSha256Signature: (msg, key) => Array.from(require('crypto').createHmac('sha256', key).update(msg).digest()),
    base64EncodeWebSafe: bytes => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_')
  };
  global.Logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const printed = [];
  global.console = Object.assign({}, console, { log: m => printed.push(m) });

  (0, eval)(fs.readFileSync(path.join(__dirname, '../src/02-security/PortalAuth.gs'), 'utf8'));
  (0, eval)(fs.readFileSync(path.join(__dirname, '../src/12-migration/GetCeoPortalLink.gs'), 'utf8'));

  const url = runGetCEOPortalLink();
  expect(printed).toEqual([url]);
  expect(url.indexOf(props.PORTAL_BASE_URL + '?pt=')).toBe(0);
  const token = decodeURIComponent(url.split('?pt=')[1]);
  expect(token.indexOf('PT1.CEO.')).toBe(0);
  expect(PortalAuth.verifyToken(token)).toBe('CEO');
  expect(Logger.info).not.toHaveBeenCalled();
});
